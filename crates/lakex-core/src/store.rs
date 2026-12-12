use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::{
    contracts::*,
    paths::{assets_dir, database_path, note_body_path, workspace_root},
    WORKSPACE_ID, TRASH_NOTEBOOK_ID,
};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("note not found: {0}")]
    NotFound(String),
    #[error("invalid note id: {0}")]
    InvalidId(String),
    #[error("transaction: {0}")]
    Transaction(String),
}

type Result<T> = std::result::Result<T, StoreError>;

pub struct Store {
    root: PathBuf,
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(data_root: &Path) -> Result<Self> {
        let root = workspace_root(data_root);
        let db_path = database_path(&root);
        if !db_path.exists() {
            crate::schema::initialize_workspace(data_root)?;
        }
        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        Ok(Self { root, conn: Mutex::new(conn) })
    }

    pub fn workspace_root(&self) -> &Path {
        &self.root
    }

    pub fn lock(&self) -> std::result::Result<std::sync::MutexGuard<'_, Connection>, StoreError> {
        self.conn.lock().map_err(|_| StoreError::Transaction("database mutex poisoned".into()))
    }

    pub fn bootstrap(&self) -> Result<WorkspaceSnapshot> {
        let conn = self.lock()?;
        let notes = query_active_notes(&conn)?;
        let last_opened_note_id = conn
            .query_row(
                "SELECT value FROM device_state WHERE key='last_opened_note_id' LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten();
        Ok(WorkspaceSnapshot {
            workspace_id: WORKSPACE_ID.to_string(),
            workspace_name: "LakexLocalNotes 本地仓库".to_string(),
            notes,
            last_opened_note_id,
            sync: SyncStatus {
                phase: "idle".to_string(),
                message: "仅本地保存".to_string(),
                last_synced_at: None,
                pending_changes: 0,
            },
        })
    }

    pub fn list_tree_nodes(&self) -> Result<Vec<TreeNode>> {
        let conn = self.lock()?;
        let sql = r#"
            WITH RECURSIVE trash_ids(id) AS (
              SELECT ? FROM tree_nodes WHERE id=?
              UNION SELECT t.id FROM tree_nodes t JOIN trash_ids ti ON t.parent_id=ti.id
            )
            SELECT t.id,t.workspace_id,t.parent_id,t.node_type,t.title,t.note_file_id,
                   t.sort_order,t.created_at,t.updated_at,t.is_conflict,t.is_purged,t.is_dirty,
                   t.cloud_deleted,t.icon,t.space,n.kind AS note_kind
            FROM tree_nodes t
            LEFT JOIN notes n ON n.id = t.note_file_id
            WHERE t.workspace_id=? AND t.deleted_at IS NULL
              AND t.id NOT IN (SELECT id FROM trash_ids)
            ORDER BY t.sort_order
        "#;
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(
            params![TRASH_NOTEBOOK_ID, TRASH_NOTEBOOK_ID, WORKSPACE_ID],
            |row| {
                Ok(TreeNode {
                    id: row.get(0)?,
                    workspace_id: row.get(1)?,
                    parent_id: row.get(2)?,
                    node_type: row.get(3)?,
                    title: row.get(4)?,
                    note_file_id: row.get(5)?,
                    sort_order: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    is_conflict: row.get::<_, i64>(9)? != 0,
                    is_purged: Some(row.get::<_, i64>(10)? != 0),
                    is_dirty: Some(row.get::<_, i64>(11)? != 0),
                    cloud_deleted: Some(row.get::<_, i64>(12)? != 0),
                    icon: row.get(13)?,
                    space: row.get(14)?,
                    kind: row.get::<_, Option<String>>(15)?,
                    description: None,
                    summary: None,
                })
            },
        )?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
    }

    pub fn list_trash(&self) -> Result<Vec<TrashItem>> {
        let conn = self.lock()?;
        let sql = r#"
            WITH RECURSIVE trash_tree(id) AS (
              SELECT t.id FROM tree_nodes t WHERE t.parent_id=? AND t.deleted_at IS NULL
              UNION
              SELECT c.id FROM tree_nodes c JOIN trash_tree tt ON c.parent_id=tt.id AND c.deleted_at IS NULL
            )
            SELECT t.id,t.title,t.node_type,t.note_file_id,t.parent_id,t.trashed_at,t.updated_at,
                   t.is_purged,t.cloud_deleted
            FROM tree_nodes t JOIN trash_tree tt ON t.id=tt.id
            ORDER BY t.sort_order
        "#;
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([TRASH_NOTEBOOK_ID], |row| {
            let note_file_id: Option<String> = row.get(3)?;
            Ok(TrashItem {
                id: row.get(0)?,
                title: row.get(1)?,
                node_type: row.get(2)?,
                has_file: note_file_id.is_some(),
                note_file_id,
                parent_id: row.get(4)?,
                deleted_at: row.get(5)?,
                updated_at: row.get(6)?,
                purged: row.get::<_, i64>(7)? != 0,
                cloud_deleted: Some(row.get::<_, i64>(8)? != 0),
                from_diary: Some(false),
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
    }

    pub fn read_note(&self, id: &str) -> Result<NoteDocument> {
        if id.is_empty() {
            return Err(StoreError::InvalidId(id.to_string()));
        }
        let conn = self.lock()?;
        let summary = query_note(&conn, id)?;
        let kind = summary.kind.clone().unwrap_or_else(|| "doc".to_string());
        let path = note_body_path(&self.root, &kind, id);
        match fs::read(&path) {
            Ok(bytes) => Ok(NoteDocument {
                summary,
                content: String::from_utf8_lossy(&bytes).to_string(),
                content_hash: Some(hash_hex(&bytes)),
                body_missing: None,
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(NoteDocument {
                summary,
                content: String::new(),
                content_hash: None,
                body_missing: Some(true),
            }),
            Err(error) => Err(StoreError::Io(error)),
        }
    }

    pub fn save_note(
        &self,
        id: &str,
        title: &str,
        content: &str,
        base_hash: Option<&str>,
    ) -> Result<SaveOutcome> {
        if id.is_empty() {
            return Err(StoreError::InvalidId(id.to_string()));
        }
        let conn = self.lock()?;
        let summary = query_note(&conn, id)?;
        let kind = summary.kind.clone().unwrap_or_else(|| "doc".to_string());
        let path = note_body_path(&self.root, &kind, id);
        let old_bytes = fs::read(&path).unwrap_or_default();
        let disk_hash = hash_hex(&old_bytes);
        if let Some(expected) = base_hash {
            if !expected.is_empty() && expected != disk_hash {
                return Ok(SaveOutcome::Conflict(SaveConflict {
                    ok: false,
                    code: "external_changed".to_string(),
                    note_id: id.to_string(),
                    disk_hash,
                }));
            }
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = path.with_file_name(format!(".{id}.lakex-save.tmp"));
        fs::write(&tmp, content.as_bytes())?;
        fs::rename(&tmp, &path)?;
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        conn.execute(
            "UPDATE notes SET title=?, updated_at=?, is_dirty=1 WHERE id=?",
            params![title, &now, id],
        )?;
        conn.execute(
            "UPDATE tree_nodes SET title=?, updated_at=? WHERE note_file_id=?",
            params![title, &now, id],
        )?;
        upsert_search_row(&conn, id, title, content)?;
        let mut saved = query_note(&conn, id)?;
        saved.title = title.to_string();
        saved.updated_at = now;
        let bytes = fs::read(&path)?;
        Ok(SaveOutcome::Saved(NoteDocument {
            summary: saved,
            content: content.to_string(),
            content_hash: Some(hash_hex(&bytes)),
            body_missing: None,
        }))
    }

    pub fn note_paths(&self, id: &str) -> Result<NotePaths> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare("SELECT title,kind FROM notes WHERE id=? AND deleted_at IS NULL")?;
        let (title, kind): (String, Option<String>) = stmt
            .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?
            .ok_or_else(|| StoreError::NotFound(id.to_string()))?;
        let kind = kind.unwrap_or_else(|| "doc".to_string());
        let path = note_body_path(&self.root, &kind, id);
        Ok(NotePaths {
            title,
            lake_path: path.to_string_lossy().to_string(),
            assets_dir: assets_dir(&self.root, id).to_string_lossy().to_string(),
        })
    }

    /// Rebuild notes_fts/search_index from the current body files.

    pub fn read_note_caches(&self, id: &str) -> Result<(Option<String>, Option<String>)> {
        let conn = self.lock()?;
        conn.query_row("SELECT md_cache,text_cache FROM notes WHERE id=?1 AND deleted_at IS NULL", [id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(StoreError::from)
    }

    pub fn update_note_caches(&self, id: &str, markdown: Option<&str>, plain: Option<&str>) -> Result<()> {
        let conn = self.lock()?;
        conn.execute("UPDATE notes SET md_cache=?2,text_cache=?3 WHERE id=?1", params![id, markdown, plain])?;
        Ok(())
    }

    pub fn ensure_note_caches(&self, id: &str, lake_content: Option<&str>) -> Result<bool> {
        let existing = self.read_note_caches(id)?;
        if existing.0.is_some() || existing.1.is_some() {
            return Ok(true);
        }
        let content = match lake_content {
            Some(value) => value.to_string(),
            None => self.read_note(id)?.content,
        };
        let plain = plain_text_for_search(&content);
        self.update_note_caches(id, Some(&content), Some(&plain))?;
        Ok(true)
    }

    pub fn rebuild_search_index(&self) -> Result<usize> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM notes_fts", [])?;
        conn.execute("DELETE FROM search_index", [])?;
        let rows: Vec<(String, String, Option<String>)> = {
            let mut stmt = conn.prepare("SELECT id,title,kind FROM notes WHERE deleted_at IS NULL")?;
            let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut count = 0usize;
        for (id, title, kind) in rows {
            let kind = kind.unwrap_or_else(|| "doc".to_string());
            let path = note_body_path(&self.root, &kind, &id);
            let Ok(bytes) = fs::read(&path) else { continue; };
            let body = String::from_utf8_lossy(&bytes);
            upsert_search_row(&conn, &id, &title, &body)?;
            count += 1;
        }
        Ok(count)
    }

    pub fn list_note_ids(&self) -> Result<Vec<String>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare("SELECT id FROM notes WHERE deleted_at IS NULL ORDER BY sort_order")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
    }
}


pub(crate) fn refresh_search_title(conn: &Connection, id: &str, title: &str) -> Result<()> {
    let text: Option<String> = conn
        .query_row("SELECT text_cache FROM notes WHERE id=?1", [id], |row| row.get(0))
        .optional()?;
    if let Some(text) = text {
        upsert_search_row(conn, id, title, &text)?;
    }
    Ok(())
}

fn plain_text_for_search(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => { in_tag = false; out.push(' '); }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
}

pub(crate) fn upsert_search_row(conn: &Connection, id: &str, title: &str, content: &str) -> Result<()> {
    let fts_available: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes_fts') AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_index')",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if !fts_available {
        return Ok(());
    }
    let previous: Option<i64> = conn
        .query_row("SELECT fts_rowid FROM search_index WHERE note_id=?1", [id], |row| row.get(0))
        .optional()?;
    if let Some(rowid) = previous {
        conn.execute("DELETE FROM notes_fts WHERE rowid=?1", [rowid])?;
        conn.execute("DELETE FROM search_index WHERE note_id=?1", [id])?;
    }
    let text = plain_text_for_search(content);
    conn.execute(
        "INSERT INTO notes_fts(title,body) VALUES(?1,?2)",
        params![crate::segment_to_index_text(title), crate::segment_to_index_text(&text)],
    )?;
    let rowid = conn.last_insert_rowid();
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    conn.execute(
        "INSERT INTO search_index(note_id,fts_rowid,title_hash,body_hash,indexed_at) VALUES(?1,?2,?3,?4,?5)",
        params![id, rowid, hash_hex(title.as_bytes()), hash_hex(text.as_bytes()), now],
    )?;
    conn.execute("UPDATE notes SET text_cache=?2 WHERE id=?1", params![id, text])?;
    Ok(())
}

fn query_active_notes(conn: &Connection) -> Result<Vec<NoteSummary>> {
    let sql = r#"
        SELECT id,title,parent_id,sort_order,updated_at,is_dirty,is_conflict,is_locked,
               locked_at,cloud_deleted,is_purged,trashed_at,kind
        FROM notes
        WHERE deleted_at IS NULL AND trashed_at IS NULL AND is_purged = 0
          AND parent_id != ?
          AND EXISTS (
            SELECT 1 FROM tree_nodes p
            WHERE p.id = notes.parent_id AND p.deleted_at IS NULL AND p.trashed_at IS NULL
          )
        ORDER BY sort_order
    "#;
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![TRASH_NOTEBOOK_ID], row_to_summary)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
}

fn query_note(conn: &Connection, id: &str) -> Result<NoteSummary> {
    let mut stmt = conn.prepare(
        "SELECT id,title,parent_id,sort_order,updated_at,is_dirty,is_conflict,is_locked,locked_at,cloud_deleted,is_purged,trashed_at,kind FROM notes WHERE id=? AND deleted_at IS NULL",
    )?;
    stmt.query_row([id], row_to_summary)
        .optional()?
        .ok_or_else(|| StoreError::NotFound(id.to_string()))
}

fn row_to_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteSummary> {
    Ok(NoteSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        parent_id: row.get(2)?,
        sort_order: row.get(3)?,
        updated_at: row.get(4)?,
        is_dirty: Some(row.get::<_, i64>(5)? != 0),
        is_conflict: row.get::<_, i64>(6)? != 0,
        is_edit_locked: Some(row.get::<_, i64>(7)? != 0),
        edit_locked_at: row.get(8)?,
        cloud_deleted: Some(row.get::<_, i64>(9)? != 0),
        is_purged: Some(row.get::<_, i64>(10)? != 0),
        trashed_at: row.get(11)?,
        kind: row.get(12)?,
    })
}

pub fn hash_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_is_stable() {
        assert_eq!(hash_hex(b"hello"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    }

    #[test]
    fn missing_database_is_initialized() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).expect("fresh workspace");
        assert!(store.bootstrap().unwrap().notes.iter().any(|note| note.id == "welcome-note"));
    }

    #[test]
    fn opens_existing_workspace_reads_and_guards_save() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace-default");
        std::fs::create_dir_all(workspace.join("notes")).unwrap();
        let db_path = workspace.join("metadata.sqlite3");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE notes (
              id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT, sort_order INTEGER NOT NULL,
              updated_at TEXT NOT NULL, is_dirty INTEGER NOT NULL DEFAULT 0, is_conflict INTEGER NOT NULL DEFAULT 0,
              is_locked INTEGER NOT NULL DEFAULT 0, locked_at TEXT, cloud_deleted INTEGER NOT NULL DEFAULT 0,
              is_purged INTEGER NOT NULL DEFAULT 0, trashed_at TEXT, kind TEXT, deleted_at TEXT
            );
            CREATE TABLE tree_nodes (
              id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT, node_type TEXT NOT NULL,
              title TEXT NOT NULL, note_file_id TEXT, sort_order INTEGER NOT NULL, created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL, is_conflict INTEGER NOT NULL DEFAULT 0, is_purged INTEGER NOT NULL DEFAULT 0,
              is_dirty INTEGER NOT NULL DEFAULT 0, cloud_deleted INTEGER NOT NULL DEFAULT 0, icon TEXT, space TEXT,
              deleted_at TEXT, trashed_at TEXT
            );
            CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO tree_nodes VALUES
              ('notebook-personal','default',NULL,'notebook','个人笔记',NULL,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,0,NULL,NULL,NULL,NULL),
              ('n1','default','notebook-personal','note','笔记 1','n1',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,0,NULL,NULL,NULL,NULL);
            INSERT INTO notes VALUES
              ('n1','笔记 1','notebook-personal',1,'2026-01-01T00:00:00.000Z',0,0,0,NULL,0,0,NULL,'doc',NULL);
            "#,
        )
        .unwrap();
        drop(conn);
        std::fs::write(workspace.join("notes/n1.lake"), "<p>hello</p>").unwrap();

        let store = Store::open(temp.path()).unwrap();
        let snapshot = store.bootstrap().unwrap();
        assert_eq!(snapshot.notes.len(), 1);
        assert_eq!(snapshot.notes[0].id, "n1");
        assert_eq!(store.list_tree_nodes().unwrap().len(), 2);
        let note = store.read_note("n1").unwrap();
        assert_eq!(note.content, "<p>hello</p>");
        let hash = note.content_hash.expect("hash");

        let conflict = store.save_note("n1", "笔记 1", "<p>next</p>", Some("wrong")).unwrap();
        assert!(matches!(conflict, SaveOutcome::Conflict(_)));
        assert_eq!(std::fs::read_to_string(workspace.join("notes/n1.lake")).unwrap(), "<p>hello</p>");

        let saved = store.save_note("n1", "笔记 1", "<p>next</p>", Some(&hash)).unwrap();
        assert!(matches!(saved, SaveOutcome::Saved(_)));
        assert_eq!(std::fs::read_to_string(workspace.join("notes/n1.lake")).unwrap(), "<p>next</p>");
    }

    #[test]
    fn save_updates_fts_index() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        {
            let mut plane = crate::StoreWritePlane::write_plane(&store).unwrap();
            plane.create_note(&crate::CreateNote {
                id: "fts-note",
                title: "搜索测试",
                parent_id: Some("notebook-welcome"),
                kind: "doc",
                sort_order: None,
            }).unwrap();
        }
        store.save_note("fts-note", "搜索测试", "<p>独一无二的关键词</p>", None).unwrap();
        let search = crate::SearchStore::open(temp.path()).unwrap();
        assert!(search.search("关键词", Some(5)).unwrap().iter().any(|hit| hit.id == "fts-note"));
    }

}
