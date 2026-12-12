use serde::Serialize;

use crate::{note_body_path, Store, StoreError};

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthNoteRef {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthHistoryMissing {
    pub id: i64,
    pub note_id: String,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthOrphanMissing {
    pub id: i64,
    pub note_id: String,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthTreeDangling {
    pub id: String,
    pub title: String,
    pub parent_id: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthParentMismatch {
    pub id: String,
    pub title: String,
    pub note_parent: Option<String>,
    pub tree_parent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DataHealthReportView {
    pub file_reconcile: Option<serde_json::Value>,
    pub file_scan_interval_hours: i64,
    pub notes_checked: i64,
    pub notes_missing_file: Vec<HealthNoteRef>,
    pub notes_hash_mismatch: Vec<HealthNoteRef>,
    pub history_checked: i64,
    pub history_missing_file: i64,
    pub history_missing_sample: Vec<HealthHistoryMissing>,
    pub orphan_rows_checked: i64,
    pub orphan_rows_file_missing: Vec<HealthOrphanMissing>,
    pub tree_checked: i64,
    pub tree_dangling_parent: Vec<HealthTreeDangling>,
    pub meta_parent_mismatch: Vec<HealthParentMismatch>,
    pub refs_checked: i64,
    pub refs_missing_resource: Vec<serde_json::Value>,
    pub checked_at: String,
}

pub fn data_health(store: &Store, file_scan_interval_hours: i64) -> Result<DataHealthReportView, StoreError> {
    let conn = store.lock()?;
    let mut report = DataHealthReportView { file_scan_interval_hours, ..Default::default() };
    let notes: Vec<(String, String, Option<String>, String)> = {
        let mut stmt = conn.prepare("SELECT id,title,parent_id,COALESCE(kind,'doc') FROM notes WHERE deleted_at IS NULL")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    report.notes_checked = notes.len() as i64;
    for (id, title, parent, kind) in &notes {
        if !note_body_path(store.workspace_root(), kind, id).exists() {
            report.notes_missing_file.push(HealthNoteRef { id: id.clone(), title: title.clone() });
        }
        if let Some(parent) = parent {
            let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id=?1)", [parent], |row| row.get(0)).unwrap_or(false);
            let tree_parent: Option<String> = conn.query_row("SELECT parent_id FROM tree_nodes WHERE id=?1", [id], |row| row.get(0)).ok();
            if !exists {
                report.tree_dangling_parent.push(HealthTreeDangling { id: id.clone(), title: title.clone(), parent_id: parent.clone() });
            } else if tree_parent.as_deref() != Some(parent.as_str()) {
                report.meta_parent_mismatch.push(HealthParentMismatch { id: id.clone(), title: title.clone(), note_parent: Some(parent.clone()), tree_parent });
            }
        }
    }
    report.tree_checked = conn.query_row("SELECT COUNT(*) FROM tree_nodes", [], |row| row.get(0)).unwrap_or(0);
    let history: Vec<(i64, String, String)> = {
        let mut stmt = conn.prepare("SELECT id,note_id,file_path FROM note_history")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    report.history_checked = history.len() as i64;
    for (id, note_id, file_path) in history {
        if !store.workspace_root().join(&file_path).exists() {
            report.history_missing_file += 1;
            if report.history_missing_sample.len() < 20 {
                report.history_missing_sample.push(HealthHistoryMissing { id, note_id, file_path });
            }
        }
    }
    let orphans: Vec<(i64, String, String, String)> = {
        let mut stmt = conn.prepare("SELECT id,note_id,filename,file_path FROM orphan_assets")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    report.orphan_rows_checked = orphans.len() as i64;
    for (id, note_id, filename, file_path) in orphans {
        if !store.workspace_root().join(&file_path).exists() {
            report.orphan_rows_file_missing.push(HealthOrphanMissing { id, note_id, filename });
        }
    }
    report.checked_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Ok(report)
}
