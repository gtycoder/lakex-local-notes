use std::{fs, time::UNIX_EPOCH};

use serde::Serialize;

use crate::{note_body_path, Store, StoreError, StoreWritePlane, CreateFolder, CreateNote};

const FALLBACK_NOTEBOOK_ID: &str = "notebook-uncategorized";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildCandidateView {
    pub note_id: String,
    pub kind: String,
    pub relative_path: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
    pub title: String,
    pub title_source: String,
    pub rebuildable: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildScanView {
    pub generated_at: String,
    pub scanned_files: usize,
    pub truncated: bool,
    pub candidates: Vec<RebuildCandidateView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildItemView {
    pub note_id: String,
    pub status: String,
    pub title: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildResultView {
    pub generated_at: String,
    pub notebook_id: String,
    pub results: Vec<RebuildItemView>,
}

fn fallback_title(id: &str) -> String {
    format!("恢复的笔记 {}", id.chars().take(8).collect::<String>())
}

pub fn scan_rebuild_candidates(store: &Store) -> Result<RebuildScanView, StoreError> {
    let conn = store.lock()?;
    let mut known = std::collections::HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT id FROM notes")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows { known.insert(row?); }
    }
    let mut candidates = Vec::new();
    let mut scanned = 0usize;
    for (kind, dir, ext) in [("doc", "notes", ".lake"), ("usheet", "usheets", ".usheet.json"), ("bitable", "bitables", ".bitable.json"), ("board", "boards", ".board.json"), ("ink", "inks", ".ink.json")] {
        let root = store.workspace_root().join(dir);
        let Ok(entries) = fs::read_dir(root) else { continue; };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() { continue; }
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else { continue; };
            if !name.ends_with(ext) { continue; }
            let id = name.trim_end_matches(ext).to_string();
            if id.is_empty() || known.contains(&id) { continue; }
            scanned += 1;
            if candidates.len() >= 2000 { continue; }
            let meta = entry.metadata().ok();
            let size = meta.as_ref().map(|value| value.len() as i64).unwrap_or(0);
            let mtime = meta.as_ref().and_then(|value| value.modified().ok()).and_then(|value| value.duration_since(UNIX_EPOCH).ok()).map(|value| value.as_millis() as i64).unwrap_or(0);
            let rebuildable = path.exists();
            candidates.push(RebuildCandidateView { note_id: id.clone(), kind: kind.to_string(), relative_path: format!("{dir}/{name}"), size_bytes: size, mtime_ms: mtime, title: fallback_title(&id), title_source: "fallback".to_string(), rebuildable, reason: if rebuildable { None } else { Some("正文文件不可读".to_string()) } });
        }
    }
    Ok(RebuildScanView { generated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true), scanned_files: scanned, truncated: candidates.len() >= 2000, candidates })
}

pub fn rebuild_orphan_notes(store: &Store, ids: &[String]) -> Result<RebuildResultView, StoreError> {
    {
        let conn = store.lock()?;
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id=?1)", [FALLBACK_NOTEBOOK_ID], |row| row.get(0)).unwrap_or(false);
        drop(conn);
        if !exists {
            let mut plane = store.write_plane().map_err(|error| StoreError::Transaction(error.to_string()))?;
            let _ = plane.create_folder(&CreateFolder { id: FALLBACK_NOTEBOOK_ID, title: "未分类", parent_id: None, node_type: "notebook", space: None, sort_order: None });
        }
    }
    let mut results = Vec::new();
    for id in ids {
        let path = ["doc", "usheet", "bitable", "board", "ink"].iter().map(|kind| (kind, note_body_path(store.workspace_root(), kind, id))).find(|(_, path)| path.exists());
        let Some((kind, path)) = path else {
            results.push(RebuildItemView { note_id: id.clone(), status: "rejected".to_string(), title: None, reason: Some("正文文件不存在".to_string()) });
            continue;
        };
        let bytes = match fs::read(&path) { Ok(bytes) => bytes, Err(error) => { results.push(RebuildItemView { note_id: id.clone(), status: "failed".to_string(), title: None, reason: Some(error.to_string()) }); continue; } };
        let title = fallback_title(id);
        let outcome = (|| -> Result<(), String> {
            let mut plane = store.write_plane().map_err(|error| error.to_string())?;
            plane.create_note(&CreateNote { id, title: &title, parent_id: Some(FALLBACK_NOTEBOOK_ID), kind, sort_order: None }).map_err(|error| error.to_string())?;
            fs::write(&path, &bytes).map_err(|error| error.to_string())?;
            drop(plane);
            let text = String::from_utf8_lossy(&bytes).to_string();
            let conn = store.lock().map_err(|error| error.to_string())?;
            conn.execute("UPDATE notes SET text_cache=?2,md_cache=NULL,is_dirty=1 WHERE id=?1", rusqlite::params![id, &text]).map_err(|error| error.to_string())?;
            Ok(())
        })();
        match outcome {
            Ok(()) => results.push(RebuildItemView { note_id: id.clone(), status: "created".to_string(), title: Some(title), reason: None }),
            Err(reason) => results.push(RebuildItemView { note_id: id.clone(), status: "failed".to_string(), title: None, reason: Some(reason) }),
        }
    }
    Ok(RebuildResultView { generated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true), notebook_id: FALLBACK_NOTEBOOK_ID.to_string(), results })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scans_and_rebuilds_orphan_body() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        std::fs::write(store.workspace_root().join("notes/orphan-1.lake"), "<p>orphan</p>").unwrap();
        let scan = scan_rebuild_candidates(&store).unwrap();
        assert!(scan.candidates.iter().any(|item| item.note_id == "orphan-1"));
        let result = rebuild_orphan_notes(&store, &["orphan-1".to_string()]).unwrap();
        assert_eq!(result.results[0].status, "created");
        assert_eq!(store.read_note("orphan-1").unwrap().summary.title, fallback_title("orphan-1"));
    }
}
