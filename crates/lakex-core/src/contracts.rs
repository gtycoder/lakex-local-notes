use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: String,
    pub title: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_purged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_deleted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_dirty: Option<bool>,
    pub is_conflict: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_edit_locked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit_locked_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDocument {
    #[serde(flatten)]
    pub summary: NoteSummary,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_missing: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConflict {
    pub ok: bool,
    pub code: String,
    pub note_id: String,
    pub disk_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SaveOutcome {
    Saved(NoteDocument),
    Conflict(SaveConflict),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub id: String,
    pub workspace_id: String,
    pub parent_id: Option<String>,
    pub node_type: String,
    pub title: String,
    pub note_file_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_purged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_dirty: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_deleted: Option<bool>,
    pub is_conflict: bool,
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub phase: String,
    pub message: String,
    pub last_synced_at: Option<String>,
    pub pending_changes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub workspace_id: String,
    pub workspace_name: String,
    pub notes: Vec<NoteSummary>,
    pub last_opened_note_id: Option<String>,
    pub sync: SyncStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub id: String,
    pub title: String,
    pub node_type: String,
    pub note_file_id: Option<String>,
    pub parent_id: Option<String>,
    pub deleted_at: Option<String>,
    pub updated_at: String,
    pub has_file: bool,
    pub purged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_deleted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_diary: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmptyTrashOutcome {
    pub purged: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotePaths {
    pub title: String,
    pub lake_path: String,
    pub assets_dir: String,
}
