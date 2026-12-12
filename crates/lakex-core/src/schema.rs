use std::{fs, path::Path};

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection};

use crate::{
    database_path, note_body_path, workspace_root, StoreError, TRASH_NOTEBOOK_ID, WORKSPACE_ID,
};

const MAIN_SCHEMA: &str = include_str!("schema/main.sql");
const QUICK_SCHEMA: &str = include_str!("schema/quick.sql");
const WELCOME_NOTE_ID: &str = "welcome-note";
const WELCOME_NOTEBOOK_ID: &str = "notebook-welcome";

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Create a brand-new, minimal but schema-complete workspace for the new Tauri app.
/// Existing workspaces are never touched.
pub fn initialize_workspace(data_root: &Path) -> Result<(), StoreError> {
    let root = workspace_root(data_root);
    fs::create_dir_all(root.join("notes"))?;
    fs::create_dir_all(root.join("note-assets"))?;
    fs::create_dir_all(root.join("quick-notes").join("items"))?;
    fs::create_dir_all(root.join("quick-notes").join("assets"))?;
    let _ = crate::settings_store::ensure_machine_key(data_root);
    let db_path = database_path(&root);
    if db_path.exists() {
        return Ok(());
    }

    let conn = Connection::open(&db_path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute_batch(MAIN_SCHEMA)?;
    let now = now_iso();
    conn.execute(
        "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,space)          VALUES(?1,?2,NULL,'notebook','回收站',NULL,0,?3,?3,0,0,1,0,NULL)",
        params![TRASH_NOTEBOOK_ID, WORKSPACE_ID, now],
    )?;
    conn.execute(
        "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,space)          VALUES(?1,?2,NULL,'notebook','我的笔记',NULL,1,?3,?3,0,0,1,0,NULL)",
        params![WELCOME_NOTEBOOK_ID, WORKSPACE_ID, now],
    )?;
    conn.execute(
        "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind) VALUES(?1,'欢迎使用 LakexLocalNote',?2,0,?3,1,'doc')",
        params![WELCOME_NOTE_ID, WELCOME_NOTEBOOK_ID, now],
    )?;
    conn.execute(
        "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,space)          VALUES(?1,?2,?3,'note','欢迎使用 LakexLocalNote',?1,0,?4,?4,0,0,1,0,NULL)",
        params![WELCOME_NOTE_ID, WORKSPACE_ID, WELCOME_NOTEBOOK_ID, now],
    )?;
    conn.execute(
        "INSERT INTO notes_fts(rowid,title,body) VALUES(1,'欢迎使用 LakexLocalNote','这是一个全新的 Tauri 应用工作区。')",
        [],
    )?;
    conn.execute(
        "INSERT INTO search_index(note_id,fts_rowid,title_hash,body_hash,indexed_at) VALUES(?1,1,'welcome','welcome',?2)",
        params![WELCOME_NOTE_ID, now],
    )?;
    drop(conn);

    let body = format!(
        "<p data-lake-id=\"welcome-p1\">欢迎使用 LakexLocalNote。</p><p data-lake-id=\"welcome-p2\">这是一个全新的工作区，可以直接开始写第一篇文档。</p>"
    );
    fs::write(note_body_path(&root, "doc", WELCOME_NOTE_ID), body)?;

    let quick_db = root.join("quick-notes").join("metadata.sqlite3");
    let quick = Connection::open(quick_db)?;
    quick.execute_batch(QUICK_SCHEMA)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    #[test]
    fn initializes_fresh_workspace_and_quick_db() {
        let temp = tempfile::tempdir().unwrap();
        initialize_workspace(temp.path()).unwrap();
        let store = Store::open(temp.path()).unwrap();
        let snapshot = store.bootstrap().unwrap();
        assert!(snapshot.notes.iter().any(|note| note.id == WELCOME_NOTE_ID));
        assert!(store.list_tree_nodes().unwrap().iter().any(|node| node.id == WELCOME_NOTEBOOK_ID));
        let root = workspace_root(temp.path());
        assert!(root.join("quick-notes/metadata.sqlite3").exists());
        assert!(note_body_path(&root, "doc", WELCOME_NOTE_ID).exists());
    }
}
