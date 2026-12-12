use std::path::Path;

use futures::StreamExt;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{assets_dir, lake_asset_key, lake_body_key, note_body_path, S3Space, S3Store, Store, StoreError};

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishReport {
    pub folders: usize,
    pub notes: usize,
    pub bodies: usize,
    pub assets: usize,
    pub quick_notes: usize,
    pub quick_assets: usize,
    pub lake_commit: String,
    pub quick_commit: String,
}

fn hash_hex(bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(bytes);
    format!("{:x}", digest.finalize())
}

/// Publish the current local workspace as a v3 lake snapshot under the S3Store prefix.
/// This is deliberately a snapshot publisher (no merge/lock yet); callers should use a
/// disposable/test prefix until the full sync round is implemented.
pub async fn publish_lake_snapshot(store: &Store, s3: &S3Store) -> Result<PublishReport, StoreError> {
    let nodes = store.list_tree_nodes()?;
    let mut notes = Vec::new();
    let mut folders = Vec::new();
    let mut report = PublishReport::default();
    for node in &nodes {
        if node.node_type == "note" {
            let doc = match store.read_note(&node.id) {
                Ok(doc) => doc,
                Err(_) => continue,
            };
            let kind = node.kind.clone().unwrap_or_else(|| "doc".to_string());
            let body = doc.content.as_bytes();
            let hash = hash_hex(body);
            let body_path = note_body_path(store.workspace_root(), &kind, &node.id);
            let bytes = std::fs::read(&body_path).map_err(StoreError::Io)?;
            let key = lake_body_key(&node.id, &hash).map_err(|error| StoreError::Transaction(error.to_string()))?;
            s3.put_object(&key, &bytes)
                .await
                .map_err(|error| StoreError::Transaction(error.to_string()))?;
            report.bodies += 1;
            let mut asset_entries = Vec::new();
            let mut upload_tasks = Vec::new();
            let note_assets = assets_dir(store.workspace_root(), &node.id);
            if let Ok(entries) = std::fs::read_dir(&note_assets) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file() { continue; }
                    let Some(filename) = path.file_name().and_then(|name| name.to_str()) else { continue };
                    let bytes = std::fs::read(&path).map_err(StoreError::Io)?;
                    let asset_hash = hash_hex(&bytes);
                    let key = lake_asset_key(&node.id, filename).map_err(|error| StoreError::Transaction(error.to_string()))?;
                    asset_entries.push(json!({ "filename": filename, "size": bytes.len(), "hash": asset_hash }));
                    upload_tasks.push(async move {
                        s3.put_object(&key, &bytes)
                            .await
                            .map_err(|error| StoreError::Transaction(error.to_string()))
                    });
                }
            }
            let mut uploads = futures::stream::iter(upload_tasks).buffer_unordered(12);
            while let Some(result) = uploads.next().await {
                result?;
                report.assets += 1;
            }
            let mut assets_hash: Option<String> = None;
            if !asset_entries.is_empty() {
                let declaration = json!({ "assets": asset_entries });
                let bytes = serde_json::to_vec(&declaration).map_err(|error| StoreError::Transaction(error.to_string()))?;
                let hash = hash_hex(&bytes);
                s3.put_asset_declaration(S3Space::Lake, &node.id, &hash, &bytes)
                    .await
                    .map_err(|error| StoreError::Transaction(error.to_string()))?;
                assets_hash = Some(hash);
            }
            let lock = store.lock().ok().and_then(|conn| conn.query_row("SELECT is_locked,locked_at FROM notes WHERE id=?1", [&node.id], |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, Option<String>>(1)?))).ok()).unwrap_or((false, None));
            notes.push(json!({
                "id": node.id,
                "title": node.title.clone(),
                "parentId": node.parent_id.clone(),
                "sortOrder": node.sort_order,
                "updatedAt": node.updated_at.clone(),
                "contentHash": hash,
                "kind": kind,
                "icon": node.icon.clone(),
                "assetsHash": assets_hash,
                "isEditLocked": lock.0,
                "editLockedAt": lock.1,
            }));
        } else {
            folders.push(json!({
                "id": node.id,
                "title": node.title.clone(),
                "parentId": node.parent_id.clone(),
                "sortOrder": node.sort_order,
                "nodeType": node.node_type.clone(),
                "icon": node.icon.clone(),
                "space": node.space.clone(),
                "updatedAt": node.updated_at.clone(),
            }));
        }
    }
    report.notes = notes.len();
    report.folders = folders.len();
    let lake = json!({ "v": 3, "space": "lake", "notes": notes, "folders": folders });
    let lake_bytes = serde_json::to_vec(&lake).map_err(|error| StoreError::Transaction(error.to_string()))?;
    report.lake_commit = hash_hex(&lake_bytes);
    s3.put_index(S3Space::Lake, &report.lake_commit, &lake_bytes)
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?;
    let quick = json!({ "v": 3, "space": "quickNotes", "items": [], "tags": [] });
    let quick_bytes = serde_json::to_vec(&quick).map_err(|error| StoreError::Transaction(error.to_string()))?;
    report.quick_commit = hash_hex(&quick_bytes);
    s3.put_index(S3Space::QuickNotes, &report.quick_commit, &quick_bytes)
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?;
    let epoch = "00000000-0000-4000-8000-000000000000";
    let pointer = json!({
        "v": 3,
        "epoch": epoch,
        "generation": 1,
        "lake": { "commit": report.lake_commit },
        "quickNotes": { "commit": report.quick_commit },
        "createdAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    });
    s3.put_json("meta/pointer.json", &pointer)
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?;
    Ok(report)
}
/// Safe first publish: works only when the remote bucket/prefix has no pointer yet.
pub async fn publish_initial(
    store: &Store,
    data_root: &Path,
    s3: &S3Store,
    device_id: &str,
) -> Result<PublishReport, StoreError> {
    if !s3
        .acquire_lock(device_id, 120_000)
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?
    {
        return Err(StoreError::Transaction("另一台设备正在发布，稍后重试".to_string()));
    }
    let result = async {
        if s3
            .read_pointer()
            .await
            .map_err(|error| StoreError::Transaction(error.to_string()))?
            .is_some()
        {
            return Err(StoreError::Transaction(
                "云端已有数据；首次发布只允许空云端，已有云端请先走导入/合并".to_string(),
            ));
        }
        publish_full_snapshot(store, data_root, s3).await
    }
    .await;
    let _ = s3.release_lock(device_id).await;
    result
}
pub async fn publish_quick_notes(
    data_root: &Path,
    s3: &S3Store,
) -> Result<(String, usize, usize), StoreError> {
    let quick = crate::QuickStore::open(data_root)
        .map_err(|error| StoreError::Transaction(error.to_string()))?;
    let notes = quick.list_quick_notes(None, None).map_err(|error| StoreError::Transaction(error.to_string()))?;
    let tags = quick.list_tags().map_err(|error| StoreError::Transaction(error.to_string()))?;
    let root = crate::workspace_root(data_root).join("quick-notes");
    let mut items = Vec::new();
    let mut assets_total = 0usize;
    for note in notes {
        let body_path = root.join("items").join(format!("{}.qnote", note.id));
        let bytes = match std::fs::read(&body_path) {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };
        let hash = hash_hex(&bytes);
        let key = crate::quick_note_body_key(&hash).map_err(|error| StoreError::Transaction(error.to_string()))?;
        s3.put_object(&key, &bytes)
            .await
            .map_err(|error| StoreError::Transaction(error.to_string()))?;
        let mut asset_entries = Vec::new();
        let dir = root.join("assets").join(&note.id);
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() { continue; }
                let Some(filename) = path.file_name().and_then(|name| name.to_str()) else { continue };
                let bytes = std::fs::read(&path).map_err(StoreError::Io)?;
                let asset_hash = hash_hex(&bytes);
                let key = crate::quick_note_asset_key(&note.id, filename).map_err(|error| StoreError::Transaction(error.to_string()))?;
                s3.put_object(&key, &bytes)
                    .await
                    .map_err(|error| StoreError::Transaction(error.to_string()))?;
                assets_total += 1;
                asset_entries.push(json!({ "filename": filename, "size": bytes.len(), "hash": asset_hash }));
            }
        }
        let mut assets_hash: Option<String> = None;
        if !asset_entries.is_empty() {
            let declaration = json!({ "assets": asset_entries });
            let bytes = serde_json::to_vec(&declaration).map_err(|error| StoreError::Transaction(error.to_string()))?;
            let hash = hash_hex(&bytes);
            s3.put_asset_declaration(S3Space::QuickNotes, &note.id, &hash, &bytes)
                .await
                .map_err(|error| StoreError::Transaction(error.to_string()))?;
            assets_hash = Some(hash);
        }
        items.push(json!({
            "id": note.id,
            "createdAt": note.created_at,
            "updatedAt": note.updated_at,
            "contentHash": hash,
            "tagIds": note.tag_ids,
            "assetsHash": assets_hash,
        }));
    }
    let tag_values: Vec<serde_json::Value> = tags.iter().map(|tag| json!({
        "id": tag.id,
        "name": tag.name,
        "createdAt": tag.created_at,
        "updatedAt": tag.updated_at,
    })).collect();
    let index = json!({ "v": 3, "space": "quickNotes", "items": items, "tags": tag_values });
    let bytes = serde_json::to_vec(&index).map_err(|error| StoreError::Transaction(error.to_string()))?;
    let commit = hash_hex(&bytes);
    s3.put_index(S3Space::QuickNotes, &commit, &bytes)
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?;
    Ok((commit, items.len(), assets_total))
}

/// Lake + quick-notes snapshot; rewrites pointer with real quick commit.
pub async fn publish_full_snapshot(
    store: &Store,
    data_root: &Path,
    s3: &S3Store,
) -> Result<PublishReport, StoreError> {
    let mut report = publish_lake_snapshot(store, s3).await?;
    let (quick_commit, quick_notes, quick_assets) = publish_quick_notes(data_root, s3).await?;
    report.quick_commit = quick_commit.clone();
    report.quick_notes = quick_notes;
    report.quick_assets = quick_assets;
    if let Some(mut pointer) = s3
        .read_pointer()
        .await
        .map_err(|error| StoreError::Transaction(error.to_string()))?
    {
        pointer.quick_notes.commit = quick_commit;
        s3.put_json("meta/pointer.json", &serde_json::to_value(&pointer).map_err(|error| StoreError::Transaction(error.to_string()))?)
            .await
            .map_err(|error| StoreError::Transaction(error.to_string()))?;
    }
    Ok(report)
}
