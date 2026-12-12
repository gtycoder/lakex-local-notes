use std::{collections::HashMap, fs, path::Path, sync::atomic::{AtomicU64, Ordering}};

use crate::{assets_dir, note_body_path, segment_to_index_text, CreateNote, Store, StoreError, StoreWritePlane};

static BLOCK_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_block_id() -> String {
    let count = BLOCK_COUNTER.fetch_add(1, Ordering::Relaxed);
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    format!("u{:08x}", (millis as u64 ^ (count << 16)) as u32)
}

fn remap_block_ids(body: &str) -> String {
    let markers = ["id=\"", "data-lake-id=\"", "list=\"", "fid=\""];
    let mut old_ids = Vec::new();
    for marker in markers {
        let mut rest = body;
        while let Some(index) = rest.find(marker) {
            let start = index + marker.len();
            let Some(end) = rest[start..].find('"') else { break; };
            let value = &rest[start..start + end];
            if !value.is_empty() && value.len() <= 64 && !value.starts_with("http") && !value.starts_with("data:") && !value.starts_with('/') && !old_ids.contains(&value.to_string()) {
                old_ids.push(value.to_string());
            }
            rest = &rest[start + end..];
        }
    }
    if old_ids.is_empty() { return body.to_string(); }
    let mut mapping = HashMap::new();
    for old in &old_ids { mapping.insert(old.clone(), next_block_id()); }
    let mut output = body.to_string();
    for (old, new) in mapping { output = output.replace(&old, &new); }
    output
}

fn rewrite_asset_ids(body: &str, source_id: &str, new_id: &str) -> String {
    let mut output = body.replace(&format!("/{source_id}/"), &format!("/{new_id}/"));
    output = output.replace(&format!("%2F{source_id}%2F"), &format!("%2F{new_id}%2F"));
    output = output.replace(&format!("%2f{source_id}%2f"), &format!("%2f{new_id}%2f"));
    output
}

fn copy_tree(source: &Path, target: &Path) -> Result<(), StoreError> {
    if !source.exists() { return Ok(()); }
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        if from.is_dir() { copy_tree(&from, &to)?; } else { fs::copy(&from, &to)?; }
    }
    Ok(())
}

pub fn duplicate_note(store: &Store, source_id: &str, new_id: &str, title: &str) -> Result<(), StoreError> {
    let source = store.read_note(source_id)?;
    let kind = source.summary.kind.clone().unwrap_or_else(|| "doc".to_string());
    let mut body = rewrite_asset_ids(&source.content, source_id, new_id);
    if kind == "doc" { body = remap_block_ids(&body); }
    {
        let mut plane = store.write_plane().map_err(|error| StoreError::Transaction(error.to_string()))?;
        plane.create_note(&CreateNote {
            id: new_id,
            title,
            parent_id: source.summary.parent_id.as_deref(),
            kind: &kind,
            sort_order: Some(source.summary.sort_order + 1),
        }).map_err(|error| StoreError::Transaction(error.to_string()))?;
    }
    let target = note_body_path(store.workspace_root(), &kind, new_id);
    if let Some(parent) = target.parent() { fs::create_dir_all(parent)?; }
    fs::write(&target, &body)?;
    let source_assets = assets_dir(store.workspace_root(), source_id);
    copy_tree(&source_assets, &assets_dir(store.workspace_root(), new_id))?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let text = segment_to_index_text(&body);
    let mut conn = store.lock()?;
    let tx = conn.transaction()?;
    tx.execute("UPDATE notes SET text_cache=?2,md_cache=NULL,updated_at=?3,is_dirty=1 WHERE id=?1", rusqlite::params![new_id, &text, &now])?;
    crate::store::upsert_search_row(&tx, new_id, title, &body)?;
    tx.commit()?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    #[test]
    fn duplicates_note_and_body() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        duplicate_note(&store, "welcome-note", "dup-smoke", "副本").unwrap();
        let note = store.read_note("dup-smoke").unwrap();
        assert_eq!(note.summary.title, "副本");
        assert!(!note.content.is_empty());
        assert_eq!(note.summary.parent_id, store.read_note("welcome-note").unwrap().summary.parent_id);
    }
}
