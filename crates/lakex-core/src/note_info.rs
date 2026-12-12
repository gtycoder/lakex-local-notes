use std::fs;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{assets_dir, note_body_path, Store, StoreError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfoAssetView {
    pub filename: String,
    pub size: u64,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfoHistoryView {
    pub id: i64,
    pub created_at: String,
    pub size: i64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfoParentView {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfoView {
    pub id: String,
    pub title: String,
    pub parent_path: String,
    pub parents: Vec<NoteInfoParentView>,
    pub card_stats: Vec<serde_json::Value>,
    pub created_at: Option<String>,
    pub updated_at: String,
    pub is_dirty: bool,
    pub is_purged: bool,
    pub cloud_deleted: bool,
    pub is_conflict: bool,
    pub is_edit_locked: bool,
    pub lake_path: String,
    pub assets_dir: String,
    pub size_bytes: u64,
    pub char_count: usize,
    pub word_count: usize,
    pub content_hash: String,
    pub assets: Vec<NoteInfoAssetView>,
    pub asset_total_bytes: u64,
    pub history: Vec<NoteInfoHistoryView>,
}

fn asset_kind(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "svg" => "image",
        "mp4" | "mov" | "webm" | "mkv" => "video",
        "mp3" | "wav" | "m4a" | "ogg" | "flac" => "audio",
        _ => "file",
    }
}

pub fn note_info(store: &Store, id: &str) -> Result<NoteInfoView, StoreError> {
    let conn = store.lock()?;
    let (title, kind, updated_at, is_dirty, is_conflict, is_locked, is_purged, cloud_deleted, parent_id): (String, String, String, i64, i64, i64, i64, i64, Option<String>) = conn
        .query_row(
            "SELECT title,COALESCE(kind,'doc'),updated_at,is_dirty,is_conflict,is_locked,is_purged,cloud_deleted,parent_id FROM notes WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?)),
        )
        .map_err(|_| StoreError::NotFound(id.to_string()))?;
    let created_at: Option<String> = conn
        .query_row("SELECT created_at FROM tree_nodes WHERE id=?1", [id], |row| row.get(0))
        .ok();
    let mut parents = Vec::new();
    let mut parent_path = Vec::new();
    let mut cursor = parent_id;
    while let Some(parent) = cursor {
        let row: Option<(String, String, Option<String>)> = conn
            .query_row("SELECT id,title,parent_id FROM tree_nodes WHERE id=?1", [&parent], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .ok();
        let Some((parent_id, title, next)) = row else { break };
        parent_path.push(title.clone());
        parents.push(NoteInfoParentView { id: parent_id, title });
        cursor = next;
    }
    parent_path.reverse();
    parents.reverse();
    let body_path = note_body_path(store.workspace_root(), &kind, id);
    let bytes = fs::read(&body_path).unwrap_or_default();
    let mut digest = Sha256::new();
    digest.update(&bytes);
    let content_hash = format!("{:x}", digest.finalize());
    let text = String::from_utf8_lossy(&bytes);
    let char_count = text.chars().count();
    let word_count = text.split_whitespace().count();
    let mut assets = Vec::new();
    let mut asset_total_bytes = 0u64;
    if let Ok(entries) = fs::read_dir(assets_dir(store.workspace_root(), id)) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(filename) = path.file_name().and_then(|name| name.to_str()) else { continue };
            let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            asset_total_bytes += size;
            assets.push(NoteInfoAssetView { filename: filename.to_string(), size, kind: asset_kind(filename).to_string() });
        }
    }
    let mut history = Vec::new();
    if let Ok(mut stmt) = conn.prepare("SELECT id,created_at,size,content_hash FROM note_history WHERE note_id=?1 ORDER BY created_at DESC") {
        if let Ok(rows) = stmt.query_map([id], |row| Ok(NoteInfoHistoryView { id: row.get(0)?, created_at: row.get(1)?, size: row.get(2)?, content_hash: row.get(3)? })) {
            history = rows.flatten().collect();
        }
    }
    Ok(NoteInfoView {
        id: id.to_string(),
        title,
        parent_path: parent_path.join(" / "),
        parents,
        card_stats: Vec::new(),
        created_at,
        updated_at,
        is_dirty: is_dirty != 0,
        is_purged: is_purged != 0,
        cloud_deleted: cloud_deleted != 0,
        is_conflict: is_conflict != 0,
        is_edit_locked: is_locked != 0,
        lake_path: body_path.to_string_lossy().to_string(),
        assets_dir: assets_dir(store.workspace_root(), id).to_string_lossy().to_string(),
        size_bytes: bytes.len() as u64,
        char_count,
        word_count,
        content_hash,
        assets,
        asset_total_bytes,
        history,
    })
}
