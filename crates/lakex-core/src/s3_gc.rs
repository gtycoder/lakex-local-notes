use std::collections::HashSet;

use serde::Serialize;

use crate::{lake_asset_key, lake_body_key, quick_note_asset_key, quick_note_body_key, S3Space, S3Store, S3StoreError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepCleanupResultView {
    pub dry_run: bool,
    pub deleted: Vec<String>,
    pub kept: usize,
}

async fn add_declaration_assets(store: &S3Store, space: S3Space, owner_id: &str, hash: &str, live: &mut HashSet<String>) -> Result<(), S3StoreError> {
    let key = match space {
        S3Space::Lake => format!("meta/assets/{owner_id}/{hash}.json"),
        S3Space::QuickNotes => format!("quick-notes/meta/assets/{owner_id}/{hash}.json"),
    };
    live.insert(key.clone());
    let Some(decl) = store.read_asset_declaration(space, owner_id, hash).await? else { return Ok(()); };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&decl.bytes) else { return Ok(()); };
    let Some(assets) = value.get("assets").and_then(serde_json::Value::as_array) else { return Ok(()); };
    for asset in assets {
        let Some(filename) = asset.get("filename").and_then(serde_json::Value::as_str) else { continue; };
        if let Ok(key) = match space {
            S3Space::Lake => lake_asset_key(owner_id, filename),
            S3Space::QuickNotes => quick_note_asset_key(owner_id, filename),
        } { live.insert(key); }
    }
    Ok(())
}

pub async fn run_deep_cleanup(
    s3: &S3Store,
    retention_days: i64,
    ignore_retention: bool,
    dry_run: bool,
) -> Result<DeepCleanupResultView, S3StoreError> {
    let Some(pointer) = s3.read_pointer().await? else {
        return Ok(DeepCleanupResultView { dry_run, deleted: Vec::new(), kept: 0 });
    };
    let mut live = HashSet::new();
    live.insert("meta/pointer.json".to_string());
    live.insert("meta/lock.json".to_string());
    live.insert(format!("meta/index/{}.json", pointer.lake.commit));
    live.insert(format!("quick-notes/meta/index/{}.json", pointer.quick_notes.commit));
    if let Some(index) = s3.read_lake_index(&pointer.lake.commit).await? {
        let value: serde_json::Value = serde_json::from_slice(&index.bytes).map_err(|error| S3StoreError::InvalidPointer(error.to_string()))?;
        if let Some(notes) = value.get("notes").and_then(serde_json::Value::as_array) {
            for note in notes {
                let Some(id) = note.get("id").and_then(serde_json::Value::as_str) else { continue; };
                let Some(hash) = note.get("contentHash").and_then(serde_json::Value::as_str) else { continue; };
                if let Ok(key) = lake_body_key(id, hash) { live.insert(key); }
                if let Some(assets_hash) = note.get("assetsHash").and_then(serde_json::Value::as_str) {
                    add_declaration_assets(s3, S3Space::Lake, id, assets_hash, &mut live).await?;
                }
            }
        }
    }
    if let Some(index) = s3.read_quick_notes_index(&pointer.quick_notes.commit).await? {
        let value: serde_json::Value = serde_json::from_slice(&index.bytes).map_err(|error| S3StoreError::InvalidPointer(error.to_string()))?;
        if let Some(items) = value.get("items").and_then(serde_json::Value::as_array) {
            for item in items {
                let Some(hash) = item.get("contentHash").and_then(serde_json::Value::as_str) else { continue; };
                if let Ok(key) = quick_note_body_key(hash) { live.insert(key); }
                let Some(id) = item.get("id").and_then(serde_json::Value::as_str) else { continue; };
                if let Some(assets_hash) = item.get("assetsHash").and_then(serde_json::Value::as_str) {
                    add_declaration_assets(s3, S3Space::QuickNotes, id, assets_hash, &mut live).await?;
                }
            }
        }
    }
    let objects = s3.list_prefix("").await?;
    let retention = chrono::Utc::now() - chrono::Duration::days(retention_days.max(1));
    let mut deleted = Vec::new();
    let mut kept = 0usize;
    for object in objects {
        if live.contains(&object.key) { kept += 1; continue; }
        if !ignore_retention {
            if let Some(modified) = object.last_modified.as_deref() {
                if let Ok(time) = chrono::DateTime::parse_from_rfc3339(modified) {
                    if time.with_timezone(&chrono::Utc) >= retention { kept += 1; continue; }
                } else { kept += 1; continue; }
            } else { kept += 1; continue; }
        }
        deleted.push(object.key.clone());
        if !dry_run { s3.delete_object(&object.key).await?; }
    }
    Ok(DeepCleanupResultView { dry_run, deleted, kept })
}
