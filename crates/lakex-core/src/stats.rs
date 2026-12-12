use std::{fs, path::Path};

use serde::Serialize;

use crate::{database_path, workspace_root, Store, StoreError};

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageOverview {
    pub root: String,
    pub db_bytes: u64,
    pub notes: i64,
    pub notebooks: i64,
    pub groups: i64,
    pub trashed_nodes: i64,
    pub tombstones: i64,
    pub history_snapshots: i64,
    pub history_bytes: u64,
    pub asset_files: i64,
    pub asset_bytes: u64,
    pub orphan_rows: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfoView {
    pub app: AppInfoView,
    pub runtime: RuntimeView,
    pub deps: serde_json::Value,
    pub paths: PathsView,
    pub storage: StorageOverview,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfoView {
    pub name: String,
    pub version: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeView {
    pub platform: String,
    pub arch: String,
    pub runtime: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathsView {
    pub user_data: String,
    pub workspace: String,
    pub logs: String,
}

fn dir_stats(path: &Path) -> (i64, u64) {
    let mut files = 0i64;
    let mut bytes = 0u64;
    let Ok(entries) = fs::read_dir(path) else { return (0, 0); };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue; };
        if meta.is_dir() {
            let (nested_files, nested_bytes) = dir_stats(&entry.path());
            files += nested_files;
            bytes += nested_bytes;
        } else {
            files += 1;
            bytes += meta.len();
        }
    }
    (files, bytes)
}

pub fn storage_overview(store: &Store) -> Result<StorageOverview, StoreError> {
    let root = store.workspace_root().to_path_buf();
    let conn = store.lock()?;
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |row| row.get(0)).unwrap_or(0) };
    let db_bytes = fs::metadata(database_path(&root)).map(|meta| meta.len()).unwrap_or(0);
    let (asset_files, asset_bytes) = dir_stats(&root.join("note-assets"));
    let history_bytes: i64 = conn
        .query_row("SELECT COALESCE(SUM(size),0) FROM note_history", [], |row| row.get(0))
        .unwrap_or(0);
    Ok(StorageOverview {
        root: root.to_string_lossy().to_string(),
        db_bytes,
        notes: count("SELECT COUNT(*) FROM notes"),
        notebooks: count("SELECT COUNT(*) FROM tree_nodes WHERE node_type='notebook'"),
        groups: count("SELECT COUNT(*) FROM tree_nodes WHERE node_type='group'"),
        trashed_nodes: count("SELECT COUNT(*) FROM tree_nodes WHERE trashed_at IS NOT NULL"),
        tombstones: count("SELECT COUNT(*) FROM deleted_notes"),
        history_snapshots: count("SELECT COUNT(*) FROM note_history"),
        history_bytes: history_bytes as u64,
        asset_files,
        asset_bytes,
        orphan_rows: count("SELECT COUNT(*) FROM orphan_assets"),
    })
}

pub fn system_info(store: &Store, data_root: &Path) -> Result<SystemInfoView, StoreError> {
    let storage = storage_overview(store)?;
    Ok(SystemInfoView {
        app: AppInfoView {
            name: "LakexLocalNote".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            description: "本地优先的 Tauri 笔记应用".to_string(),
        },
        runtime: RuntimeView {
            platform: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            runtime: "Tauri 2 / Rust".to_string(),
        },
        deps: serde_json::json!({ "tauri": "2.13", "rust": "stable" }),
        paths: PathsView {
            user_data: data_root.to_string_lossy().to_string(),
            workspace: workspace_root(data_root).to_string_lossy().to_string(),
            logs: data_root.join("logs").to_string_lossy().to_string(),
        },
        storage,
    })
}
