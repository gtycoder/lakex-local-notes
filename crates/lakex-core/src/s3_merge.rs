use std::{collections::HashSet, fs, path::Path};

use serde::Deserialize;

use crate::{
    lake_body_key, note_body_path, Store, StoreError, StoreWritePlane, TRASH_NOTEBOOK_ID,
    WORKSPACE_ID,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteFolder {
    id: String,
    title: String,
    parent_id: Option<String>,
    #[serde(default)]
    sort_order: i64,
    node_type: String,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    space: Option<String>,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    trashed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteNote {
    id: String,
    title: String,
    parent_id: Option<String>,
    #[serde(default)]
    sort_order: i64,
    updated_at: String,
    content_hash: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    trashed_at: Option<String>,
    #[serde(default)]
    is_edit_locked: bool,
    #[serde(default)]
    edit_locked_at: Option<String>,
}


#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct PositionEntry {
    pub parent_id: Option<String>,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct LockEntry {
    pub locked: bool,
    pub locked_at: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct SyncBaseline {
    pub notes: Vec<String>,
    pub folders: Vec<String>,
    #[serde(default)]
    pub note_hashes: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub note_positions: std::collections::HashMap<String, PositionEntry>,
    #[serde(default)]
    pub folder_positions: std::collections::HashMap<String, PositionEntry>,
    #[serde(default)]
    pub note_locks: std::collections::HashMap<String, LockEntry>,
}

pub fn load_sync_baseline(data_root: &Path) -> SyncBaseline {
    let path = data_root.join("sync-v3").join("tauri-baseline.json");
    fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
}

pub fn save_sync_baseline(store: &Store, data_root: &Path) -> Result<(), StoreError> {
    let nodes = store.list_tree_nodes()?;
    let mut note_hashes = std::collections::HashMap::new();
    let mut note_positions = std::collections::HashMap::new();
    let mut folder_positions = std::collections::HashMap::new();
    let mut note_locks = std::collections::HashMap::new();
    for node in nodes.iter() {
        if node.node_type == "note" {
            let kind = node.kind.clone().unwrap_or_else(|| "doc".to_string());
            let path = note_body_path(store.workspace_root(), &kind, &node.id);
            if let Ok(bytes) = fs::read(path) {
                note_hashes.insert(node.id.clone(), crate::store::hash_hex(&bytes));
            }
            note_positions.insert(node.id.clone(), PositionEntry { parent_id: node.parent_id.clone(), sort_order: node.sort_order });
            let lock = store.lock().ok().and_then(|conn| conn.query_row("SELECT is_locked,locked_at FROM notes WHERE id=?1", [&node.id], |row| Ok(LockEntry { locked: row.get::<_, i64>(0)? != 0, locked_at: row.get(1)? })).ok()).unwrap_or_default();
            note_locks.insert(node.id.clone(), lock);
        } else {
            folder_positions.insert(node.id.clone(), PositionEntry { parent_id: node.parent_id.clone(), sort_order: node.sort_order });
        }
    }
    let baseline = SyncBaseline {
        notes: nodes.iter().filter(|node| node.node_type == "note").map(|node| node.id.clone()).collect(),
        folders: nodes.iter().filter(|node| node.node_type != "note").map(|node| node.id.clone()).collect(),
        note_hashes,
        note_positions,
        folder_positions,
        note_locks,
    };
    let dir = data_root.join("sync-v3");
    fs::create_dir_all(&dir)?;
    let path = dir.join("tauri-baseline.json");
    fs::write(path, serde_json::to_vec_pretty(&baseline).map_err(|error| StoreError::Transaction(error.to_string()))?)?;
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteLakeIndex {
    folders: Vec<RemoteFolder>,
    notes: Vec<RemoteNote>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeReport {
    pub folders_inserted: usize,
    pub folders_updated: usize,
    pub notes_inserted: usize,
    pub notes_updated: usize,
    pub notes_kept: usize,
    pub notes_deleted: usize,
    pub folders_deleted: usize,
    pub conflicts: usize,
    pub skipped: usize,
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub async fn merge_lake_index(
    store: &Store,
    s3: &crate::S3Store,
    index_bytes: &[u8],
    baseline: Option<&SyncBaseline>,
) -> Result<MergeReport, StoreError> {
    let index: RemoteLakeIndex = serde_json::from_slice(index_bytes)
        .map_err(|error| StoreError::Transaction(format!("remote index: {error}")))?;
    let remote_note_ids: HashSet<String> = index.notes.iter().map(|note| note.id.clone()).collect();
    let remote_folder_ids: HashSet<String> = index.folders.iter().map(|folder| folder.id.clone()).collect();
    let mut report = MergeReport::default();
    for folder in index.folders {
        if folder.trashed_at.is_some() {
            report.skipped += 1;
            continue;
        }
        let node_type = if folder.node_type == "group" { "group" } else { "notebook" };
        let local_folder: Option<(String, Option<String>, i64)> = {
            let conn = store.lock()?;
            conn.query_row("SELECT updated_at,parent_id,sort_order FROM tree_nodes WHERE id=?1", [&folder.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).ok()
        };
        let local_updated = local_folder.as_ref().map(|(updated, _, _)| updated.clone());
        let conn = store.lock()?;
        if local_updated.is_none() {
            conn.execute(
                "INSERT OR IGNORE INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,icon,space) VALUES(?1,?2,?3,?4,?5,NULL,?6,?7,?7,0,0,0,0,?8,?9)",
                rusqlite::params![folder.id, WORKSPACE_ID, folder.parent_id, node_type, folder.title, folder.sort_order, now_iso(), folder.icon, folder.space],
            )?;
            report.folders_inserted += 1;
        } else if local_updated.as_deref().unwrap_or("") < folder.updated_at.as_str() {
            let base = baseline.and_then(|value| value.folder_positions.get(&folder.id));
            let local_position = local_folder.as_ref().and_then(|(_, parent, sort)| parent.clone().map(|p| (p, *sort)));
            let local_changed = match (base, &local_position) { (Some(base), Some((parent, sort))) => base.parent_id.as_ref() != Some(parent) || base.sort_order != *sort, _ => false };
            let remote_changed = match base { Some(base) => base.parent_id != folder.parent_id || base.sort_order != folder.sort_order, None => false };
            let (parent, sort) = if local_changed && !remote_changed { local_position.map(|(parent, sort)| (Some(parent), sort)).unwrap_or((folder.parent_id.clone(), folder.sort_order)) } else { (folder.parent_id.clone(), folder.sort_order) };
            conn.execute(
                "UPDATE tree_nodes SET title=?2,parent_id=?3,sort_order=?4,icon=?5,space=?6,updated_at=?7,is_dirty=0 WHERE id=?1",
                rusqlite::params![folder.id, folder.title, parent, sort, folder.icon, folder.space, folder.updated_at],
            )?;
            report.folders_updated += 1;
        }
    }
    for note in index.notes {
        if note.trashed_at.is_some() {
            report.skipped += 1;
            continue;
        }
        let local: Option<(String, Option<String>, i64, Option<String>, i64)> = {
            let conn = store.lock()?;
            conn.query_row("SELECT updated_at,kind,is_dirty,parent_id,sort_order FROM notes WHERE id=?1 AND deleted_at IS NULL", [&note.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))
                .ok()
        };
        let local_kind = local.as_ref().and_then(|(_, kind, _, _, _)| kind.clone()).unwrap_or_else(|| "doc".to_string());
        let local_hash = local.as_ref().and_then(|(_, _, _, _, _)| fs::read(note_body_path(store.workspace_root(), &local_kind, &note.id)).ok()).map(|bytes| crate::store::hash_hex(&bytes));
        let baseline_hash = baseline.and_then(|value| value.note_hashes.get(&note.id));
        let local_lock = { let conn = store.lock()?; conn.query_row("SELECT is_locked,locked_at FROM notes WHERE id=?1", [&note.id], |row| Ok(LockEntry { locked: row.get::<_, i64>(0)? != 0, locked_at: row.get(1)? })).ok() };
        let base_lock = baseline.and_then(|value| value.note_locks.get(&note.id));
        let remote_locked = note.is_edit_locked;
        let remote_locked_at = note.edit_locked_at.clone();
        let local_lock_changed = match (&local_lock, base_lock) { (Some(local), Some(base)) => local.locked != base.locked || local.locked_at != base.locked_at, _ => false };
        let remote_lock_changed = match base_lock { Some(base) => base.locked != remote_locked || base.locked_at != remote_locked_at, None => remote_locked };
        let target_lock = if local_lock_changed && !remote_lock_changed { local_lock.clone().unwrap_or_default() } else { LockEntry { locked: remote_locked, locked_at: remote_locked_at.clone() } };
        let base_position = baseline.and_then(|value| value.note_positions.get(&note.id));
        let local_position = local.as_ref().and_then(|(_, _, _, parent, sort)| parent.clone().map(|p| (p, *sort)));
        let local_position_changed = match (base_position, &local_position) { (Some(base), Some((parent, sort))) => base.parent_id.as_ref() != Some(parent) || base.sort_order != *sort, _ => false };
        let remote_position_changed = match base_position { Some(base) => base.parent_id != note.parent_id || base.sort_order != note.sort_order, None => false };
        let use_local_position = local_position_changed && !remote_position_changed;
        let (target_parent, target_sort) = if use_local_position {
            match &local_position { Some((parent, sort)) => (Some(parent.clone()), *sort), None => (note.parent_id.clone(), note.sort_order) }
        } else { (note.parent_id.clone(), note.sort_order) };
        let (should_apply, conflicting) = match (&local, baseline_hash) {
            (None, _) => (true, false),
            (Some((_updated, _, dirty, _, _)), Some(base)) => {
                let local_changed = local_hash.as_deref() != Some(base.as_str());
                let remote_changed = note.content_hash != *base;
                let conflict = local_changed && remote_changed;
                (local_changed || remote_changed, conflict || *dirty != 0)
            }
            (Some((updated, _, dirty, _, _)), None) => (updated.as_str() < note.updated_at.as_str(), *dirty != 0),
        };
        if !should_apply {
            if local.is_some() && (remote_position_changed || local_position_changed) && !use_local_position {
                let conn = store.lock()?;
                conn.execute("UPDATE notes SET parent_id=?2,sort_order=?3 WHERE id=?1", rusqlite::params![note.id, target_parent, target_sort])?;
                conn.execute("UPDATE tree_nodes SET parent_id=?2,sort_order=?3 WHERE id=?1", rusqlite::params![note.id, target_parent, target_sort])?;
                if remote_lock_changed && !local_lock_changed { conn.execute("UPDATE notes SET is_locked=?2,locked_at=?3 WHERE id=?1", rusqlite::params![note.id, if target_lock.locked { 1 } else { 0 }, target_lock.locked_at])?; }
                report.notes_updated += 1;
            } else {
                report.notes_kept += 1;
            }
            continue;
        }
        let body_key = lake_body_key(&note.id, &note.content_hash).map_err(|error| StoreError::Transaction(error.to_string()))?;
        let Some(object) = s3.read_object(&body_key).await.map_err(|error| StoreError::Transaction(error.to_string()))? else {
            report.skipped += 1;
            continue;
        };
        let kind = note.kind.clone().or_else(|| local.as_ref().and_then(|(_, kind, _, _, _)| kind.clone())).unwrap_or_else(|| "doc".to_string());
        let history_ref = if local.is_some() {
            store.create_history_snapshot(&note.id, None, None).ok().flatten()
        } else { None };
        if conflicting {
            let conflict_id = format!("{}-{}", note.id, chrono::Utc::now().timestamp_millis());
            let _ = store.lock().and_then(|conn| {
                conn.execute(
                    "INSERT OR REPLACE INTO sync_conflicts(id,note_id,space,kind,at,title,local_hash,remote_hash,history_ref,acked_at,resolved_at,resolution) VALUES(?1,?2,'lake','remote_wins',?3,?4,NULL,?5,?6,NULL,NULL,NULL)",
                    rusqlite::params![conflict_id, note.id, now_iso(), note.title, note.content_hash, history_ref.map(|id| id.to_string())],
                ).map_err(StoreError::from)
            });
            report.conflicts += 1;
        }
        let body_path = note_body_path(store.workspace_root(), &kind, &note.id);
        if let Some(parent) = body_path.parent() { let _ = fs::create_dir_all(parent); }
        fs::write(&body_path, &object.bytes).map_err(StoreError::Io)?;
        let text = String::from_utf8_lossy(&object.bytes);
        let mut conn = store.lock()?;
        let tx = conn.transaction()?;
        if local.is_some() {
            tx.execute(
                "UPDATE notes SET title=?2,parent_id=?3,sort_order=?4,updated_at=?5,kind=?6,text_cache=?7,is_dirty=0,is_locked=?8,locked_at=?9 WHERE id=?1",
                rusqlite::params![note.id, note.title, target_parent, target_sort, note.updated_at, kind, text, if target_lock.locked { 1 } else { 0 }, target_lock.locked_at],
            )?;
            tx.execute(
                "UPDATE tree_nodes SET title=?2,parent_id=?3,sort_order=?4,icon=?5,updated_at=?6,is_dirty=0 WHERE id=?1",
                rusqlite::params![note.id, note.title, target_parent, target_sort, note.icon, note.updated_at],
            )?;
            report.notes_updated += 1;
        } else {
            tx.execute(
                "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind,text_cache,is_locked,locked_at) VALUES(?1,?2,?3,?4,?5,0,?6,?7,?8,?9)",
                rusqlite::params![note.id, note.title, target_parent, target_sort, note.updated_at, kind, text, if target_lock.locked { 1 } else { 0 }, target_lock.locked_at],
            )?;
            tx.execute(
                "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,icon,space) VALUES(?1,?2,?3,'note',?4,?1,?5,?6,?6,0,0,0,0,?7,NULL)",
                rusqlite::params![note.id, WORKSPACE_ID, target_parent, note.title, target_sort, now_iso(), note.icon],
            )?;
            report.notes_inserted += 1;
        }
        let _ = crate::store::upsert_search_row(&tx, &note.id, &note.title, &text);
        tx.commit()?;
    }
    if let Some(baseline) = baseline {
        let baseline_ids: HashSet<&str> = baseline.notes.iter().map(String::as_str).collect();
        let local: Vec<(String, i64)> = {
            let conn = store.lock()?;
            let mut stmt = conn.prepare("SELECT id,is_dirty FROM notes WHERE deleted_at IS NULL AND trashed_at IS NULL")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (id, dirty) in local {
            if baseline_ids.contains(id.as_str()) && !remote_note_ids.contains(&id) && dirty == 0 {
                if store.write_plane().and_then(|mut plane| plane.soft_delete_tree_node(&id).map(|_| ())).is_ok() {
                    let _ = store.lock().and_then(|conn| {
                        conn.execute("UPDATE notes SET cloud_deleted=1 WHERE id=?1", [&id])?;
                        conn.execute("UPDATE tree_nodes SET cloud_deleted=1 WHERE id=?1", [&id])?;
                        Ok::<_, StoreError>(())
                    });
                    report.notes_deleted += 1;
                } else {
                    report.skipped += 1;
                }
            }
        }
        let baseline_folder_ids: HashSet<&str> = baseline.folders.iter().map(String::as_str).collect();
        let baseline_note_ids: HashSet<&str> = baseline.notes.iter().map(String::as_str).collect();
        let local_folders: Vec<String> = {
            let conn = store.lock()?;
            let mut stmt = conn.prepare("SELECT id FROM tree_nodes WHERE node_type != 'note' AND id != ?1 AND deleted_at IS NULL AND trashed_at IS NULL AND COALESCE(space,'') != 'diary'")?;
            let rows = stmt.query_map([TRASH_NOTEBOOK_ID], |row| row.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for id in local_folders {
            if !baseline_folder_ids.contains(id.as_str()) || remote_folder_ids.contains(&id) { continue; }
            let descendants: Vec<(String, String, i64)> = {
                let conn = store.lock()?;
                let mut stmt = conn.prepare("WITH RECURSIVE subtree(id) AS (SELECT ?1 UNION ALL SELECT c.id FROM tree_nodes c JOIN subtree s ON c.parent_id=s.id WHERE c.deleted_at IS NULL) SELECT t.id,t.node_type,t.is_dirty FROM tree_nodes t JOIN subtree s ON t.id=s.id")?;
                let rows = stmt.query_map([&id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let safe = descendants.iter().all(|(node_id, node_type, dirty)| {
                if *dirty != 0 { return false; }
                if node_type == "note" { baseline_note_ids.contains(node_id.as_str()) } else { baseline_folder_ids.contains(node_id.as_str()) || node_id == &id }
            });
            if !safe { report.skipped += 1; continue; }
            if store.write_plane().and_then(|mut plane| plane.soft_delete_tree_node(&id).map(|_| ())).is_ok() {
                let _ = store.lock().and_then(|conn| {
                    conn.execute("UPDATE notes SET cloud_deleted=1 WHERE id IN (WITH RECURSIVE subtree(id) AS (SELECT ?1 UNION ALL SELECT c.id FROM tree_nodes c JOIN subtree s ON c.parent_id=s.id) SELECT id FROM subtree)", [&id])?;
                    conn.execute("UPDATE tree_nodes SET cloud_deleted=1 WHERE id IN (WITH RECURSIVE subtree(id) AS (SELECT ?1 UNION ALL SELECT c.id FROM tree_nodes c JOIN subtree s ON c.parent_id=s.id) SELECT id FROM subtree)", [&id])?;
                    Ok::<_, StoreError>(())
                });
                report.folders_deleted += 1;
            } else {
                report.skipped += 1;
            }
        }
    }

    // Keep the hidden trash notebook present for a fresh local workspace.
    let conn = store.lock()?;
    let has_trash: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id=?)", [TRASH_NOTEBOOK_ID], |row| row.get(0)).unwrap_or(false);
    if !has_trash {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted) VALUES(?1,?2,NULL,'notebook','回收站',NULL,0,?3,?3,0,0,1,0)",
            rusqlite::params![TRASH_NOTEBOOK_ID, WORKSPACE_ID, now_iso()],
        );
    }
    Ok(report)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictRowView {
    pub id: String,
    pub note_id: String,
    pub space: String,
    pub kind: String,
    pub at: String,
    pub title: Option<String>,
    pub local_hash: Option<String>,
    pub remote_hash: Option<String>,
    pub history_ref: Option<String>,
    pub acked_at: Option<String>,
    pub resolved_at: Option<String>,
    pub resolution: Option<String>,
}

pub fn list_sync_conflicts(store: &Store) -> Result<(Vec<SyncConflictRowView>, i64), StoreError> {
    let conn = store.lock()?;
    let mut stmt = conn.prepare("SELECT id,note_id,space,kind,at,title,local_hash,remote_hash,history_ref,acked_at,resolved_at,resolution FROM sync_conflicts ORDER BY at DESC")?;
    let rows = stmt.query_map([], |row| Ok(SyncConflictRowView {
        id: row.get(0)?, note_id: row.get(1)?, space: row.get(2)?, kind: row.get(3)?, at: row.get(4)?,
        title: row.get(5)?, local_hash: row.get(6)?, remote_hash: row.get(7)?, history_ref: row.get(8)?,
        acked_at: row.get(9)?, resolved_at: row.get(10)?, resolution: row.get(11)?,
    }))?;
    let items = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    let unacked: i64 = conn.query_row("SELECT COUNT(*) FROM sync_conflicts WHERE acked_at IS NULL", [], |row| row.get(0))?;
    Ok((items, unacked))
}

pub fn ack_sync_conflicts(store: &Store, ids: &[String]) -> Result<(), StoreError> {
    let conn = store.lock()?;
    let now = now_iso();
    for id in ids {
        conn.execute("UPDATE sync_conflicts SET acked_at=?2 WHERE id=?1 AND acked_at IS NULL", rusqlite::params![id, &now])?;
    }
    Ok(())
}

/// Successful full publish: active local rows now match the remote snapshot.
pub fn mark_workspace_synced(store: &Store) -> Result<(), StoreError> {
    let conn = store.lock()?;
    conn.execute("UPDATE notes SET is_dirty=0, restore_pending_at=NULL WHERE deleted_at IS NULL AND trashed_at IS NULL", [])?;
    conn.execute("UPDATE tree_nodes SET is_dirty=0 WHERE deleted_at IS NULL AND trashed_at IS NULL", [])?;
    Ok(())
}

pub fn restore_sync_conflict(store: &Store, id: &str) -> Result<(), StoreError> {
    let history_ref: Option<String> = {
        let conn = store.lock()?;
        conn.query_row("SELECT history_ref FROM sync_conflicts WHERE id=?1", [id], |row| row.get(0)).ok()
    };
    let Some(history_ref) = history_ref else { return Err(StoreError::NotFound(id.to_string())); };
    let history_id: i64 = history_ref.parse().map_err(|_| StoreError::InvalidId(history_ref))?;
    store.restore_history(history_id).map_err(|error| StoreError::Transaction(error.to_string()))?;
    let conn = store.lock()?;
    conn.execute("UPDATE sync_conflicts SET resolved_at=?2,resolution='restored' WHERE id=?1", rusqlite::params![id, now_iso()])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_and_loads_baseline_ids() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        save_sync_baseline(&store, temp.path()).unwrap();
        let baseline = load_sync_baseline(temp.path());
        assert!(baseline.notes.iter().any(|id| id == "welcome-note"));
        assert!(!baseline.note_hashes.get("welcome-note").unwrap_or(&String::new()).is_empty());
        assert!(baseline.note_positions.contains_key("welcome-note"));
        assert!(baseline.note_locks.contains_key("welcome-note"));
        assert!(baseline.folder_positions.values().any(|entry| entry.parent_id.is_none()));
    }

    #[test]
    fn successful_sync_clears_active_dirty_flags() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        {
            let mut plane = store.write_plane().unwrap();
            let node = plane.create_note(&crate::CreateNote { id: "dirty-note", title: "Dirty", parent_id: Some("notebook-welcome"), kind: "doc", sort_order: None }).unwrap();
            assert_eq!(node.id, "dirty-note");
        }
        mark_workspace_synced(&store).unwrap();
        let conn = store.lock().unwrap();
        let dirty: i64 = conn.query_row("SELECT is_dirty FROM notes WHERE id='dirty-note'", [], |row| row.get(0)).unwrap();
        assert_eq!(dirty, 0);
    }
}
