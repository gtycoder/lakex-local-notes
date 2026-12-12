use std::{collections::HashMap, fs};

use serde::Deserialize;

use crate::{note_body_path, segment_to_index_text, Store, StoreError, TRASH_NOTEBOOK_ID, WORKSPACE_ID};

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
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteLakeIndex {
    folders: Vec<RemoteFolder>,
    notes: Vec<RemoteNote>,
}


/// Restore one missing document body from the current remote lake index.
pub async fn restore_note_body_from_cloud(
    store: &Store,
    s3: &crate::S3Store,
    note_id: &str,
) -> Result<bool, StoreError> {
    let Some(pointer) = s3.read_pointer().await.map_err(|error| StoreError::Transaction(error.to_string()))? else { return Ok(false); };
    let Some(object) = s3.read_lake_index(&pointer.lake.commit).await.map_err(|error| StoreError::Transaction(error.to_string()))? else { return Ok(false); };
    let index: RemoteLakeIndex = serde_json::from_slice(&object.bytes).map_err(|error| StoreError::Transaction(format!("remote index: {error}")))?;
    let Some(remote) = index.notes.into_iter().find(|note| note.id == note_id) else { return Ok(false); };
    let key = crate::lake_body_key(note_id, &remote.content_hash).map_err(|error| StoreError::Transaction(error.to_string()))?;
    let Some(body) = s3.read_object(&key).await.map_err(|error| StoreError::Transaction(error.to_string()))? else { return Ok(false); };
    let kind = remote.kind.clone().unwrap_or_else(|| "doc".to_string());
    let path = note_body_path(store.workspace_root(), &kind, note_id);
    if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
    fs::write(&path, &body.bytes)?;
    let text = String::from_utf8_lossy(&body.bytes).to_string();
    let mut conn = store.lock()?;
    let tx = conn.transaction()?;
    tx.execute("UPDATE notes SET text_cache=?2,is_dirty=0,updated_at=?3 WHERE id=?1", rusqlite::params![note_id, &text, &remote.updated_at])?;
    tx.execute("UPDATE tree_nodes SET updated_at=?2,is_dirty=0 WHERE id=?1", rusqlite::params![note_id, &remote.updated_at])?;
    let _ = crate::store::upsert_search_row(&tx, note_id, &remote.title, &text);
    tx.commit()?;
    Ok(true)
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub folders: usize,
    pub notes: usize,
    pub bodies: usize,
    pub missing_bodies: usize,
    pub skipped_trashed: usize,
    pub assets: usize,
    pub quick_notes: usize,
    pub quick_assets: usize,
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn plain_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => { in_tag = false; out.push(' '); }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
}

/// Apply a remote lake index to a fresh local workspace. Bodies are supplied by the caller
/// (S3 or a test map) so this function is deterministic and network-free.
pub fn apply_lake_index(
    store: &Store,
    index_bytes: &[u8],
    bodies: &HashMap<String, Vec<u8>>,
    limit: Option<usize>,
) -> Result<ImportReport, StoreError> {
    let index: RemoteLakeIndex = serde_json::from_slice(index_bytes)
        .map_err(|error| StoreError::Transaction(format!("remote index: {error}")))?;
    let now = now_iso();
    let mut conn = store.lock()?;
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM notes", [])?;
    tx.execute("DELETE FROM tree_nodes", [])?;
    tx.execute("DELETE FROM deleted_notes", [])?;
    tx.execute("DELETE FROM notes_fts", [])?;
    tx.execute("DELETE FROM search_index", [])?;
    let mut report = ImportReport::default();
    for folder in &index.folders {
        if folder.trashed_at.is_some() {
            report.skipped_trashed += 1;
            continue;
        }
        let node_type = if folder.node_type == "group" { "group" } else { "notebook" };
        let parent = folder.parent_id.as_deref();
        tx.execute(
            "INSERT OR REPLACE INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,icon,space)              VALUES(?1,?2,?3,?4,?5,NULL,?6,?7,?7,0,0,0,0,?8,?9)",
            rusqlite::params![folder.id, WORKSPACE_ID, parent, node_type, folder.title, folder.sort_order, now, folder.icon, folder.space],
        )?;
        report.folders += 1;
    }
    for note in index.notes.iter().take(limit.unwrap_or(usize::MAX)) {
        if note.content_hash.is_empty() {
            report.missing_bodies += 1;
            continue;
        }
        let Some(body) = bodies.get(&note.content_hash) else {
            report.missing_bodies += 1;
            continue;
        };
        let kind = note.kind.clone().unwrap_or_else(|| "doc".to_string());
        let body_text = String::from_utf8_lossy(body);
        tx.execute(
            "INSERT OR REPLACE INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind,text_cache) VALUES(?1,?2,?3,?4,?5,0,?6,?7)",
            rusqlite::params![note.id, note.title, note.parent_id, note.sort_order, note.updated_at, kind, body_text],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,icon,space)              VALUES(?1,?2,?3,'note',?4,?1,?5,?6,?6,0,0,0,0,?7,NULL)",
            rusqlite::params![note.id, WORKSPACE_ID, note.parent_id, note.title, note.sort_order, now, note.icon],
        )?;
        let path = note_body_path(store.workspace_root(), &kind, &note.id);
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(path, body)?;
        let text = plain_text(&body_text);
        tx.execute(
            "INSERT INTO notes_fts(title,body) VALUES(?1,?2)",
            rusqlite::params![segment_to_index_text(&note.title), segment_to_index_text(&text)],
        )?;
        let fts_rowid = tx.last_insert_rowid();
        tx.execute(
            "INSERT OR REPLACE INTO search_index(note_id,fts_rowid,title_hash,body_hash,indexed_at) VALUES(?1,?2,?3,?4,?5)",
            rusqlite::params![note.id, fts_rowid, note.title, note.content_hash, now],
        )?;
        report.notes += 1;
        report.bodies += 1;
    }
    // Ensure the special trash notebook exists even when the remote index has no trash folder.
    let has_trash: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id=?)", [TRASH_NOTEBOOK_ID], |row| row.get(0))?;
    if !has_trash {
        tx.execute(
            "INSERT OR REPLACE INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted)              VALUES(?1,?2,NULL,'notebook','回收站',NULL,0,?3,?3,0,0,0,0)",
            rusqlite::params![TRASH_NOTEBOOK_ID, WORKSPACE_ID, now],
        )?;
    }
    tx.commit()?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_remote_lake_index_and_bodies() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        let index = serde_json::json!({
            "folders": [{ "id": "nf1", "title": "云端笔记本", "parentId": null, "sortOrder": 0, "nodeType": "notebook" }],
            "notes": [{ "id": "n1", "title": "云端文档", "parentId": "nf1", "sortOrder": 0, "updatedAt": "2026-01-01T00:00:00.000Z", "contentHash": "h1" }]
        });
        let mut bodies = HashMap::new();
        bodies.insert("h1".to_string(), b"<p>cloud body</p>".to_vec());
        let report = apply_lake_index(&store, serde_json::to_vec(&index).unwrap().as_slice(), &bodies, None).unwrap();
        assert_eq!(report.folders, 1);
        assert_eq!(report.notes, 1);
        assert_eq!(store.read_note("n1").unwrap().content, "<p>cloud body</p>");
        assert!(store.bootstrap().unwrap().notes.iter().any(|note| note.id == "n1"));
        let search = crate::SearchStore::open(temp.path()).unwrap();
        assert!(search.search("云端文档", Some(5)).unwrap().iter().any(|hit| hit.id == "n1"));
    }
}
