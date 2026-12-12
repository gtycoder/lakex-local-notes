use std::collections::HashSet;

use serde::Serialize;

use crate::{note_body_path, Store, StoreError, StoreWritePlane};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingBodyView {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub updated_at: String,
    pub parent_id: Option<String>,
    pub history_count: i64,
    pub last_history_id: Option<i64>,
    pub has_sync_base: bool,
    pub cloud_configured: bool,
    pub recovery: String,
}

pub fn list_missing_bodies(store: &Store, baseline_ids: &HashSet<String>, cloud_configured: bool) -> Result<Vec<MissingBodyView>, StoreError> {
    let conn = store.lock()?;
    let mut stmt = conn.prepare("SELECT id,title,parent_id,COALESCE(kind,'doc'),updated_at FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)))?;
    let mut result = Vec::new();
    for row in rows {
        let (id, title, parent_id, kind, updated_at) = row?;
        if note_body_path(store.workspace_root(), &kind, &id).exists() { continue; }
        let history_count: i64 = conn.query_row("SELECT COUNT(*) FROM note_history WHERE note_id=?1", [&id], |row| row.get(0)).unwrap_or(0);
        let last_history_id: Option<i64> = conn.query_row("SELECT MAX(id) FROM note_history WHERE note_id=?1", [&id], |row| row.get(0)).ok();
        let has_sync_base = baseline_ids.contains(&id);
        let recovery = if cloud_configured && has_sync_base { "cloud" } else if history_count > 0 { "history" } else { "none" };
        result.push(MissingBodyView { id, title, kind, updated_at, parent_id, history_count, last_history_id, has_sync_base, cloud_configured, recovery: recovery.to_string() });
    }
    Ok(result)
}

pub fn purge_missing_body(store: &Store, id: &str) -> Result<(), StoreError> {
    let mut plane = store.write_plane().map_err(|error| StoreError::Transaction(error.to_string()))?;
    plane.soft_delete_tree_node(id).map_err(|error| StoreError::Transaction(error.to_string()))?;
    plane.purge_trash_node(id).map_err(|error| StoreError::Transaction(error.to_string()))?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    #[test]
    fn lists_and_purges_missing_body() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        let path = note_body_path(store.workspace_root(), "doc", "welcome-note");
        std::fs::remove_file(path).unwrap();
        let missing = list_missing_bodies(&store, &HashSet::new(), false).unwrap();
        assert!(missing.iter().any(|item| item.id == "welcome-note" && item.recovery == "none"));
        purge_missing_body(&store, "welcome-note").unwrap();
        assert!(store.read_note("welcome-note").is_err());
    }
}
