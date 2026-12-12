//! Read-only desktop Quick Notes store.
//!
//! Mirrors the read surface of the Electron `QuickNotesStore` / `QuickNotesQueries`:
//! a separate SQLite database at `<workspace>/quick-notes/metadata.sqlite3`, body
//! files at `<workspace>/quick-notes/items/{id}.qnote` (JSON envelope
//! `{version,text,body,images}`), and the shared tag tables (`tags`, `tag_links`).
//!
//! The store never writes. The SQLite connection is opened read-write only so
//! WAL databases can be read without checkpointing tricks, then pinned with
//! `PRAGMA query_only=1` so accidental writes are rejected by SQLite itself.
//!
//! `tag_links.target_kind` values:
//! - `"quickNote"` — quick note <-> tag links (see `electron/quickNoteTagLinksStore.ts`);
//! - `"note"` — document <-> tag links, migrated into this database (261107).
//!
//! List output intentionally matches the TypeScript `QuickNoteListSummary` shape
//! (camelCase via serde) and is a pure database projection: it never reads
//! `.qnote` bodies, matching the DT-05 performance rule in the Electron app.
//!
//! Integration: register the module in `crates/lakex-core/src/lib.rs` (`mod
//! quick_store; pub use quick_store::*`) and expose it through the Tauri
//! adapter (desktop only). Nothing in this file depends on Tauri or a UI.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use crate::paths::workspace_root;

/// Quick Notes subdirectory inside `workspace-default`.
pub const QUICK_NOTES_DIR: &str = "quick-notes";
/// `tag_links.target_kind` for quick notes.
pub const TARGET_KIND_QUICK_NOTE: &str = "quickNote";
/// `tag_links.target_kind` for regular documents (migrated into the quick-notes DB).
pub const TARGET_KIND_NOTE: &str = "note";

#[derive(Debug, thiserror::Error)]
pub enum QuickStoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("quick note not found: {0}")]
    NotFound(String),
    #[error("invalid quick note id: {0}")]
    InvalidId(String),
    #[error("invalid quick note body: {0}")]
    InvalidBody(String),
    #[error("quick notes database missing: {0}")]
    DatabaseMissing(String),
    #[error("quick note database mutex poisoned")]
    MutexPoisoned,
}

type Result<T> = std::result::Result<T, QuickStoreError>;

/// Row projection of `quick_notes` used by both list and detail reads.
#[derive(Debug, Clone)]
struct QuickNoteRow {
    id: String,
    created_at: String,
    updated_at: String,
    preview_text: String,
    image_count: i64,
    content_hash: String,
    is_dirty: i64,
    is_conflict: i64,
}

impl QuickNoteRow {
    fn sync_state(&self) -> QuickNoteSyncState {
        if self.is_dirty != 0 {
            QuickNoteSyncState::Local
        } else {
            QuickNoteSyncState::Synced
        }
    }
}

/// TS `QuickNoteSummary.syncState` subset actually produced by the desktop store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QuickNoteSyncState {
    Local,
    Synced,
}

/// TS `QuickNoteListSummary` (src/lib/types.ts): database projection, no body reads.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteListSummary {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub preview_text: String,
    pub image_count: i64,
    pub content_hash: String,
    pub sync_state: QuickNoteSyncState,
    pub is_conflict: bool,
    /// Linked tag IDs, ordered by `tag_links.position, tag_id` (same as Electron).
    pub tag_ids: Vec<String>,
    /// Display names aligned 1:1 with `tag_ids`; unknown IDs resolve to an empty string.
    pub tags: Vec<String>,
    /// Distinct asset MIME types (used by the UI "images / attachments" filter).
    pub asset_mime_types: Vec<String>,
}

/// TS `QuickNoteTag` (src/core/quickNoteTags.ts).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteTag {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
}

/// One row of the shared `tag_links` table.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagLink {
    pub target_kind: String,
    pub target_id: String,
    pub tag_id: String,
    pub position: i64,
}

/// TS `QuickNoteDocument` + a missing-body signal.
///
/// `content` is the raw `.qnote` envelope parsed as JSON (`{version,text,body,images}`).
/// Tag IDs/names live on the document because the envelope itself carries no tags.
/// The Tauri adapter that feeds `readQuickNote` should merge `tagIds`/`tags` into
/// `content` and resolve image URLs, exactly like `mapQuickNoteRow` in TypeScript.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteDocument {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub preview_text: String,
    pub image_count: i64,
    pub content_hash: String,
    pub sync_state: QuickNoteSyncState,
    pub is_conflict: bool,
    pub tag_ids: Vec<String>,
    pub tags: Vec<String>,
    /// `None` when the body file is missing (see `body_missing`).
    pub content: Option<Value>,
    /// `true` when `items/{id}.qnote` is absent. Never thrown: matches the
    /// project rule that missing bodies are surfaced, not fatal.
    pub body_missing: bool,
}

/// Read-only handle over one Quick Notes database.
#[derive(Debug)]
pub struct QuickStore {
    root: PathBuf,
    db_path: PathBuf,
    items_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl QuickStore {
    /// Open from the desktop data root (e.g. `default_data_root()`):
    /// `<data_root>/workspace-default/quick-notes/metadata.sqlite3`.
    pub fn open(data_root: &Path) -> Result<Self> {
        Self::open_workspace(&workspace_root(data_root))
    }

    /// Open from an explicit workspace root:
    /// `<workspace_root>/quick-notes/metadata.sqlite3`.
    pub fn open_workspace(workspace_root: &Path) -> Result<Self> {
        Self::open_quick_notes_root(&workspace_root.join(QUICK_NOTES_DIR))
    }

    /// Open from an explicit `quick-notes` directory (tests, backups, future layouts).
    pub fn open_quick_notes_root(root: &Path) -> Result<Self> {
        let root = root.to_path_buf();
        let db_path = root.join("metadata.sqlite3");
        if !db_path.exists() {
            return Err(QuickStoreError::DatabaseMissing(db_path.display().to_string()));
        }
        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI,
        )?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // Read-only contract enforced by SQLite: writes fail even if a future
        // internal helper forgets it is only allowed to SELECT.
        conn.pragma_update(None, "query_only", true)?;
        Ok(Self {
            items_dir: root.join("items"),
            root,
            db_path,
            conn: Mutex::new(conn),
        })
    }

    /// `<workspace>/quick-notes`.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `<workspace>/quick-notes/metadata.sqlite3`.
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// `<workspace>/quick-notes/items`.
    pub fn items_dir(&self) -> &Path {
        &self.items_dir
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| QuickStoreError::MutexPoisoned)
    }

    fn item_path(&self, id: &str) -> Result<PathBuf> {
        if !is_safe_path_segment(id) {
            return Err(QuickStoreError::InvalidId(id.to_string()));
        }
        Ok(self.items_dir.join(format!("{id}.qnote")))
    }

    /// List quick note summaries, newest first (`created_at DESC`), optionally
    /// paginated. `limit`/`offset` are applied by SQLite, so very large
    /// libraries stay bounded. This is a DB-only projection and never opens
    /// `.qnote` body files (DT-05).
    pub fn list_quick_notes(
        &self,
        limit: Option<u32>,
        offset: Option<u32>,
    ) -> Result<Vec<QuickNoteListSummary>> {
        let conn = self.lock()?;
        let limit = limit.map(i64::from).unwrap_or(-1);
        let offset = offset.map(i64::from).unwrap_or(0);
        let rows = {
            let mut stmt = conn.prepare(
                "SELECT id, created_at, updated_at, preview_text, image_count, content_hash, is_dirty, is_conflict \
                 FROM quick_notes ORDER BY created_at DESC, id DESC LIMIT ?1 OFFSET ?2",
            )?;
            let rows = stmt.query_map(params![limit, offset], row_to_quick_note)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let tag_names = query_tag_names(&conn)?;
        let mut tag_ids_by_note: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT target_id, tag_id FROM tag_links WHERE target_kind=?1 \
                 ORDER BY target_id, position, tag_id",
            )?;
            let rows = stmt.query_map([TARGET_KIND_QUICK_NOTE], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (note_id, tag_id) = row?;
                tag_ids_by_note.entry(note_id).or_default().push(tag_id);
            }
        }

        let mut asset_mime_types: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT quick_note_id, mime_type FROM quick_note_assets \
                 ORDER BY quick_note_id, mime_type",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (note_id, mime_type) = row?;
                asset_mime_types.entry(note_id).or_default().push(mime_type);
            }
        }

        Ok(rows
            .iter()
            .map(|row| {
                let tag_ids = tag_ids_by_note.get(&row.id).cloned().unwrap_or_default();
                summary_of(
                    row,
                    tag_ids,
                    &tag_names,
                    asset_mime_types.get(&row.id).cloned().unwrap_or_default(),
                )
            })
            .collect())
    }

    /// Read one quick note document. The body is parsed from
    /// `items/{id}.qnote`; if the file is missing the metadata is still
    /// returned with `body_missing = true` and `content = None`.
    pub fn pending_count(&self) -> Result<i64> {
        let conn = self.lock()?;
        conn.query_row("SELECT COUNT(*) FROM quick_notes WHERE is_dirty=1", [], |row| row.get(0)).map_err(QuickStoreError::Sqlite)
    }

    pub fn read_quick_note(&self, id: &str) -> Result<QuickNoteDocument> {
        let path = self.item_path(id)?;
        let conn = self.lock()?;
        let row = query_quick_note_row(&conn, id)?.ok_or_else(|| QuickStoreError::NotFound(id.to_string()))?;
        let tag_ids = query_tag_ids(&conn, TARGET_KIND_QUICK_NOTE, id)?;
        let tag_names = query_tag_names(&conn)?;
        // Body files can be large (up to 4 MB); do not hold the DB mutex while
        // reading them.
        drop(conn);
        let content = match fs::read(&path) {
            Ok(bytes) => {
                let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
                    QuickStoreError::InvalidBody(format!("{}: {error}", path.display()))
                })?;
                if !value.is_object() {
                    return Err(QuickStoreError::InvalidBody(format!(
                        "{}: expected a JSON object",
                        path.display()
                    )));
                }
                Some(value)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(QuickStoreError::Io(error)),
        };
        let body_missing = content.is_none();
        let sync_state = row.sync_state();
        let is_conflict = row.is_conflict != 0;
        let tags = tag_ids
            .iter()
            .map(|tag_id| tag_names.get(tag_id).cloned().unwrap_or_default())
            .collect();
        Ok(QuickNoteDocument {
            id: row.id,
            created_at: row.created_at,
            updated_at: row.updated_at,
            preview_text: row.preview_text,
            image_count: row.image_count,
            content_hash: row.content_hash,
            sync_state,
            is_conflict,
            tag_ids,
            tags,
            content,
            body_missing,
        })
    }

    /// Tag directory in the local display order used by Electron:
    /// manual order (`device_state.quick_tags_manual_order = "1"`) sorts by
    /// `sort_order, name`; otherwise newest first (`created_at DESC, name`).
    ///
    /// Note: Rust string comparison is code-point order, while the TypeScript
    /// store uses `localeCompare("zh-CN")`; the two can differ for CJK names.
    pub fn list_tags(&self) -> Result<Vec<QuickNoteTag>> {
        let conn = self.lock()?;
        let manual = conn
            .query_row(
                "SELECT value FROM device_state WHERE key='quick_tags_manual_order'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .as_deref()
            == Some("1");
        let mut stmt = conn.prepare("SELECT id, name, sort_order, created_at, updated_at FROM tags")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(2)?,
                QuickNoteTag {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                },
            ))
        })?;
        let mut tags = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        if manual {
            tags.sort_by(|(left_order, left), (right_order, right)| {
                left_order
                    .cmp(right_order)
                    .then_with(|| left.name.cmp(&right.name))
                    .then_with(|| left.id.cmp(&right.id))
            });
        } else {
            tags.sort_by(|(_, left), (_, right)| {
                right
                    .created_at
                    .cmp(&left.created_at)
                    .then_with(|| left.name.cmp(&right.name))
                    .then_with(|| left.id.cmp(&right.id))
            });
        }
        Ok(tags.into_iter().map(|(_, tag)| tag).collect())
    }

    /// `tag_links` rows for one target kind, ordered like Electron's `listAll()`:
    /// `target_id, position, tag_id`.
    ///
    /// Use `TARGET_KIND_QUICK_NOTE` for quick notes and `TARGET_KIND_NOTE` for
    /// regular documents (the task's `target_kind='note'`).
    pub fn list_tag_links(&self, target_kind: &str) -> Result<Vec<TagLink>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT target_kind, target_id, tag_id, position FROM tag_links \
             WHERE target_kind=?1 ORDER BY target_id, position, tag_id",
        )?;
        let rows = stmt.query_map([target_kind], |row| {
            Ok(TagLink {
                target_kind: row.get(0)?,
                target_id: row.get(1)?,
                tag_id: row.get(2)?,
                position: row.get(3)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
    }

    /// Convenience for the common `target_kind='note'` listing (document tags).
    pub fn list_note_tag_links(&self) -> Result<Vec<TagLink>> {
        self.list_tag_links(TARGET_KIND_NOTE)
    }
}

fn query_quick_note_row(conn: &Connection, id: &str) -> Result<Option<QuickNoteRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, created_at, updated_at, preview_text, image_count, content_hash, is_dirty, is_conflict \
         FROM quick_notes WHERE id=?1",
    )?;
    stmt.query_row([id], row_to_quick_note).optional().map_err(Into::into)
}

fn query_tag_ids(conn: &Connection, target_kind: &str, target_id: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT tag_id FROM tag_links WHERE target_kind=?1 AND target_id=?2 \
         ORDER BY position, tag_id",
    )?;
    let rows = stmt.query_map(params![target_kind, target_id], |row| row.get::<_, String>(0))?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn query_tag_names(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT id, name FROM tags")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    let mut names = HashMap::new();
    for row in rows {
        let (id, name) = row?;
        names.insert(id, name);
    }
    Ok(names)
}

fn row_to_quick_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<QuickNoteRow> {
    Ok(QuickNoteRow {
        id: row.get(0)?,
        created_at: row.get(1)?,
        updated_at: row.get(2)?,
        preview_text: row.get(3)?,
        image_count: row.get(4)?,
        content_hash: row.get(5)?,
        is_dirty: row.get(6)?,
        is_conflict: row.get(7)?,
    })
}

fn summary_of(
    row: &QuickNoteRow,
    tag_ids: Vec<String>,
    tag_names: &HashMap<String, String>,
    asset_mime_types: Vec<String>,
) -> QuickNoteListSummary {
    let tags = tag_ids
        .iter()
        .map(|tag_id| tag_names.get(tag_id).cloned().unwrap_or_default())
        .collect();
    QuickNoteListSummary {
        id: row.id.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        preview_text: row.preview_text.clone(),
        image_count: row.image_count,
        content_hash: row.content_hash.clone(),
        sync_state: row.sync_state(),
        is_conflict: row.is_conflict != 0,
        tag_ids,
        tags,
        asset_mime_types,
    }
}

/// Same rule as `src/core/storeUtils.ts#isSafePathSegment`: body file names are
/// built from the id, so reject anything that could escape `items/`.
fn is_safe_path_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.contains('/')
        && !segment.contains('\\')
        && !segment.chars().any(char::is_control)
}


#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteTrashItem {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_deleted: Option<bool>,
}

impl QuickStore {
    pub fn list_quick_note_trash(&self) -> Result<Vec<QuickNoteTrashItem>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id,created_at,updated_at,deleted_at,cloud_deleted FROM quick_note_deleted WHERE purged_at IS NULL ORDER BY deleted_at DESC",
        )?;
        let rows = stmt.query_map([], |row| Ok(QuickNoteTrashItem {
            id: row.get(0)?,
            created_at: row.get(1)?,
            updated_at: row.get(2)?,
            deleted_at: row.get(3)?,
            cloud_deleted: Some(row.get::<_, i64>(4)? != 0),
        }))?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(QuickStoreError::Sqlite)
    }

    pub fn read_quick_note_trash(&self, id: &str) -> Result<QuickNoteDocument> {
        let path = self.item_path(id)?;
        let conn = self.lock()?;
        let (created_at, updated_at): (String, String) = conn
            .query_row(
                "SELECT created_at,updated_at FROM quick_note_deleted WHERE id=?1 AND purged_at IS NULL",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| QuickStoreError::NotFound(id.to_string()))?;
        drop(conn);
        let content = match fs::read(&path) {
            Ok(bytes) => {
                let value: Value = serde_json::from_slice(&bytes)
                    .map_err(|error| QuickStoreError::InvalidBody(format!("{}: {error}", path.display())))?;
                Some(value)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(QuickStoreError::Io(error)),
        };
        let text = content.as_ref().and_then(|value| value.get("text")).and_then(Value::as_str).unwrap_or("");
        let images = content.as_ref().and_then(|value| value.get("images")).and_then(Value::as_array).map(|items| items.len()).unwrap_or(0);
        Ok(QuickNoteDocument {
            id: id.to_string(),
            created_at,
            updated_at,
            preview_text: text.chars().take(120).collect(),
            image_count: images as i64,
            content_hash: String::new(),
            sync_state: QuickNoteSyncState::Local,
            is_conflict: false,
            tag_ids: Vec::new(),
            tags: Vec::new(),
            content,
            body_missing: content_is_missing(&path),
        })
    }
}

fn content_is_missing(path: &std::path::Path) -> bool {
    !path.exists()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::TempDir;

    const Q1_BODY: &str = r#"{"version":3,"text":"hello","body":"<p>hello</p>","images":[{"id":"img-1","filename":"a.png","mimeType":"image/png","width":10,"height":10,"size":123,"hash":"h1"}]}"#;

    fn fixture() -> (TempDir, QuickStore) {
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace-default");
        let quick_root = workspace.join(QUICK_NOTES_DIR);
        fs::create_dir_all(quick_root.join("items")).unwrap();
        let db_path = quick_root.join("metadata.sqlite3");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE quick_notes (
                  id TEXT PRIMARY KEY,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  preview_text TEXT NOT NULL,
                  image_count INTEGER NOT NULL,
                  content_hash TEXT NOT NULL,
                  is_dirty INTEGER NOT NULL DEFAULT 0,
                  is_conflict INTEGER NOT NULL DEFAULT 0,
                  cloud_deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE quick_note_assets (
                  id TEXT PRIMARY KEY,
                  quick_note_id TEXT NOT NULL,
                  filename TEXT NOT NULL,
                  mime_type TEXT NOT NULL,
                  width INTEGER,
                  height INTEGER,
                  size INTEGER NOT NULL,
                  content_hash TEXT NOT NULL
                );
                CREATE TABLE quick_note_deleted (
                  id TEXT PRIMARY KEY,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  deleted_at TEXT NOT NULL,
                  conversion_target_note_id TEXT,
                  ready_to_sync INTEGER NOT NULL DEFAULT 1,
                  purged_at TEXT,
                  cloud_deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE tags (
                  id TEXT PRIMARY KEY,
                  name TEXT NOT NULL,
                  sort_order INTEGER NOT NULL DEFAULT 0,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE TABLE tag_links (
                  target_kind TEXT NOT NULL,
                  target_id TEXT NOT NULL,
                  tag_id TEXT NOT NULL,
                  position INTEGER NOT NULL DEFAULT 0,
                  PRIMARY KEY(target_kind, target_id, tag_id)
                );
                CREATE TABLE tag_link_versions (
                  target_kind TEXT NOT NULL,
                  target_id TEXT NOT NULL,
                  links_updated_at TEXT NOT NULL,
                  PRIMARY KEY(target_kind, target_id)
                );
                CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

                INSERT INTO quick_notes VALUES
                  ('q1','2026-01-01T00:00:00.000Z','2026-01-05T00:00:00.000Z','第一条小记',2,'hash-q1',1,0,0),
                  ('q2','2026-01-02T00:00:00.000Z','2026-01-06T00:00:00.000Z','第二条小记',1,'hash-q2',0,1,0);
                INSERT INTO quick_note_assets VALUES
                  ('a1','q1','a.png','image/png',10,10,123,'ah1'),
                  ('a2','q1','b.pdf','application/pdf',NULL,NULL,456,'ah2'),
                  ('a3','q2','c.jpg','image/jpeg',5,5,789,'ah3');
                INSERT INTO quick_note_deleted VALUES
                  ('q-deleted','2026-01-03T00:00:00.000Z','2026-01-03T00:00:00.000Z','2026-01-04T00:00:00.000Z',NULL,1,NULL,0);
                INSERT INTO tags VALUES
                  ('t1','工作',0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
                  ('t2','灵感',1,'2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z');
                INSERT INTO tag_links VALUES
                  ('quickNote','q1','t1',0),
                  ('quickNote','q1','t2',1),
                  ('quickNote','q2','t2',0),
                  ('note','n1','t1',0);
                INSERT INTO device_state VALUES ('quick_tombstones_published_at','0');
                "#,
            )
            .unwrap();
        }
        std::fs::write(quick_root.join("items/q1.qnote"), Q1_BODY).unwrap();
        let store = QuickStore::open(temp.path()).unwrap();
        (temp, store)
    }

    #[test]
    fn lists_two_quick_notes_with_tags_and_asset_mime_types() {
        let (_temp, store) = fixture();
        let notes = store.list_quick_notes(None, None).unwrap();
        assert_eq!(notes.len(), 2);
        // created_at DESC: q2 is newer.
        assert_eq!(notes[0].id, "q2");
        assert_eq!(notes[0].preview_text, "第二条小记");
        assert_eq!(notes[0].image_count, 1);
        assert_eq!(notes[0].content_hash, "hash-q2");
        assert_eq!(notes[0].sync_state, QuickNoteSyncState::Synced);
        assert!(notes[0].is_conflict);
        assert_eq!(notes[0].tag_ids, vec!["t2"]);
        assert_eq!(notes[0].tags, vec!["灵感"]);
        assert_eq!(notes[0].asset_mime_types, vec!["image/jpeg"]);

        assert_eq!(notes[1].id, "q1");
        assert_eq!(notes[1].sync_state, QuickNoteSyncState::Local);
        assert!(!notes[1].is_conflict);
        assert_eq!(notes[1].tag_ids, vec!["t1", "t2"]);
        assert_eq!(notes[1].tags, vec!["工作", "灵感"]);
        assert_eq!(notes[1].asset_mime_types, vec!["application/pdf", "image/png"]);

        // camelCase contract for the TypeScript adapter.
        let value = serde_json::to_value(&notes[0]).unwrap();
        assert_eq!(value["createdAt"], "2026-01-02T00:00:00.000Z");
        assert_eq!(value["previewText"], "第二条小记");
        assert_eq!(value["syncState"], "synced");
        assert_eq!(value["tagIds"], json!(["t2"]));
        assert_eq!(value["assetMimeTypes"], json!(["image/jpeg"]));
    }

    #[test]
    fn list_supports_limit_and_offset() {
        let (_temp, store) = fixture();
        let first = store.list_quick_notes(Some(1), None).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, "q2");
        let second = store.list_quick_notes(Some(1), Some(1)).unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].id, "q1");
        assert!(store.list_quick_notes(Some(0), None).unwrap().is_empty());
        assert_eq!(store.list_quick_notes(None, Some(1)).unwrap().len(), 1);
    }

    #[test]
    fn reads_qnote_envelope_and_reports_missing_body() {
        let (_temp, store) = fixture();
        let document = store.read_quick_note("q1").unwrap();
        assert!(!document.body_missing);
        assert_eq!(document.id, "q1");
        assert_eq!(document.content_hash, "hash-q1");
        assert_eq!(document.tag_ids, vec!["t1", "t2"]);
        assert_eq!(document.tags, vec!["工作", "灵感"]);
        let content = document.content.as_ref().expect("parsed qnote envelope");
        assert_eq!(content["version"], 3);
        assert_eq!(content["text"], "hello");
        assert_eq!(content["body"], "<p>hello</p>");
        assert_eq!(content["images"][0]["filename"], "a.png");

        // q2 has a database row but no items/q2.qnote file.
        let missing = store.read_quick_note("q2").unwrap();
        assert!(missing.body_missing);
        assert!(missing.content.is_none());
        assert_eq!(missing.tag_ids, vec!["t2"]);
        assert_eq!(missing.updated_at, "2026-01-06T00:00:00.000Z");
        let value = serde_json::to_value(&missing).unwrap();
        assert_eq!(value["bodyMissing"], true);
        assert!(value["content"].is_null());
    }

    #[test]
    fn rejects_unknown_and_unsafe_ids() {
        let (_temp, store) = fixture();
        assert!(matches!(
            store.read_quick_note("missing"),
            Err(QuickStoreError::NotFound(_))
        ));
        assert!(matches!(
            store.read_quick_note("../escape"),
            Err(QuickStoreError::InvalidId(_))
        ));
        assert!(matches!(store.read_quick_note(""), Err(QuickStoreError::InvalidId(_))));
    }

    #[test]
    fn lists_tags_in_local_display_order() {
        let (_temp, store) = fixture();
        let tags = store.list_tags().unwrap();
        assert_eq!(tags.len(), 2);
        // Default order: created_at DESC, then name.
        assert_eq!(tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(), vec!["灵感", "工作"]);
        let value = serde_json::to_value(&tags[0]).unwrap();
        assert_eq!(value["createdAt"], "2026-01-02T00:00:00.000Z");

        // Manual order is a device-local flag: sort_order wins once set.
        let conn = Connection::open(store.db_path()).unwrap();
        conn.execute("UPDATE tags SET sort_order=0 WHERE id='t1'", []).unwrap();
        conn.execute("UPDATE tags SET sort_order=1 WHERE id='t2'", []).unwrap();
        conn.execute("INSERT INTO device_state(key,value) VALUES('quick_tags_manual_order','1')", [])
            .unwrap();
        drop(conn);
        let manual = store.list_tags().unwrap();
        // Manual order flips the default: 工作 (t1) now comes first.
        assert_eq!(manual.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(), vec!["工作", "灵感"]);
    }

    #[test]
    fn lists_tag_links_for_notes_and_quick_notes() {
        let (_temp, store) = fixture();
        let quick_links = store.list_tag_links(TARGET_KIND_QUICK_NOTE).unwrap();
        assert_eq!(quick_links.len(), 3);
        assert_eq!(quick_links[0].target_id, "q1");
        assert_eq!(quick_links[0].tag_id, "t1");
        assert_eq!(quick_links[0].position, 0);
        assert_eq!(quick_links[1].tag_id, "t2");

        let note_links = store.list_note_tag_links().unwrap();
        assert_eq!(note_links.len(), 1);
        assert_eq!(note_links[0].target_kind, "note");
        assert_eq!(note_links[0].target_id, "n1");
        assert_eq!(note_links[0].tag_id, "t1");

        assert!(store.list_tag_links("unknown").unwrap().is_empty());
    }

    #[test]
    fn rejects_write_attempts_on_the_read_only_connection() {
        let (_temp, store) = fixture();
        let conn = store.lock().unwrap();
        let error = conn.execute("DELETE FROM quick_notes", []).unwrap_err();
        assert!(error.to_string().contains("readonly"), "unexpected error: {error}");
    }

    #[test]
    fn missing_database_is_an_error() {
        let temp = TempDir::new().unwrap();
        let error = QuickStore::open(temp.path()).unwrap_err();
        assert!(matches!(error, QuickStoreError::DatabaseMissing(_)));
    }
}
