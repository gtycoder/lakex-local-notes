//! Desktop Quick Notes write plane (first slice): body files, quick_notes rows, tag links.
//!
//! # Semantics source (read these before changing behaviour)
//!
//! - electron/quickNotes/schema.ts: the quick-notes database DDL (WAL, foreign keys, real
//!   column lists of quick_notes / quick_note_assets / tags / tag_links / tag_link_versions);
//! - electron/quickNotes/savePipeline.ts: save order invariant (staging -> DB transaction ->
//!   promote), previewQuickNote, content_hash = sha256(serialized envelope);
//! - electron/quickNotes/tagLinks.ts + electron/quickNoteTagService.ts: the only coordination
//!   layer for tag directory + relations (delete = absence, local pending-delete suppression,
//!   per-target relation version for LWW);
//! - src/core/quickNoteModel.ts: envelope {version,text,body,images}, limits, validation;
//! - src/core/quickNoteTags.ts: tag name normalization, derived id (t_ + sha256 prefix),
//!   per-target tag cap;
//! - src/mobile/data/schema.ts: tag_links / tag_link_versions columns are the same on mobile;
//! - src/lib/native.ts: createQuickNote / updateQuickNote / setQuickNoteTags / setNoteTags /
//!   create|update|deleteQuickNoteTag.
//!
//! The read surface lives in quick_store.rs; this file only writes.
//!
//! # Order invariant (copied from savePipeline.ts, do not "optimize")
//!
//! One save = (1) body bytes into items/.{id}.qnote.tmp (staging), (2) one DB transaction
//! (row / asset rows / tag links), (3) rename to items/{id}.qnote (promote). A body file never
//! reaches the real path before the DB commits: if the DB fails, the real path keeps the old
//! content and the staging file is removed by StagedBody's Drop. If promote fails or the
//! process dies between commit and rename, the DB row is newer and a .tmp is left behind; the
//! startup sweep (recover_staged_writes, TODO in this slice) must promote when
//! sha256(tmp) == quick_notes.content_hash and discard otherwise (TS recoverStagedSaves,
//! "only complete, never revert").
//!
//! # tags_updated_at on desktop = tag_link_versions.links_updated_at
//!
//! The desktop quick-notes DB has no quick_notes.tags_updated_at column (that is the mobile
//! schema); the relation version lives in tag_link_versions(target_kind,target_id,
//! links_updated_at). Every tags_updated_at in this file means that table (empty string = no
//! version recorded yet). Do not add a column.
//!
//! # TODO (next write-plane slices, do not implement elsewhere first)
//!
//! - delete_quick_note soft delete: row leaves quick_notes, tombstone
//!   quick_note_deleted(created_at, updated_at, deleted_at, conversion_target_note_id=NULL,
//!   ready_to_sync=1); delete quick_note_assets rows; keep body/assets files and tag links
//!   (restore needs them); idempotent when the row is already gone. No tombstone for
//!   conversion.
//! - restore_quick_note: tombstone must exist (conversion_target_note_id IS NULL AND
//!   purged_at IS NULL) and the body file must exist; re-validate the envelope, recompute
//!   content_hash from the canonical serialization, INSERT OR REPLACE quick_notes with
//!   is_dirty=1, restore_pending_at=now, cloud_deleted=0, rewrite asset rows, delete the
//!   tombstone, and bump tag_link_versions only when relations exist.
//! - purge_quick_note: tombstone must exist; set purged_at=now, ready_to_sync=1,
//!   cloud_deleted=0; remove quickNote links + versions; after commit delete
//!   items/{id}.qnote and assets/{id}/ (missing files are not an error).
//! - recover_staged_writes: items/.*.qnote.tmp sweep as described above.
//! - Search index (FTS + ledger) refresh: TS reindexQuickNoteFromDisk / removeQuickNoteSearchIndex
//!   has no Rust counterpart yet, so this file never touches FTS.
//! - Staging of image/attachment bytes (stageImage / stageFile / discardDraft), remote import,
//!   conflict archive and the conversion journal are separate slices.
//!
//! # Caller class (AGENTS 3#23)
//!
//! Everything here is a U (user) write: writing a quick note, tagging, tag directory
//! maintenance. Sync mirror writes must use their own path; do not reuse these guards for
//! remote application (set_quick_note_tags validates tag existence and bumps the relation
//! version because it is a local user action).
//!
//! # Known deviations from TypeScript (deliberate, so they are not filed as bugs)
//!
//! - Tag names are not NFC-normalized (no unicode-normalization dependency; this slice must
//!   not touch Cargo.toml). Names get trim + whitespace collapsing + length checks; the
//!   renderer already sends NFC strings.
//! - preview_text truncates by Unicode scalar (TS truncates by UTF-16 code unit).
//! - Body synthesis from plain text derives paragraph ids from (note_id, line index) instead
//!   of random ids: the same input produces the same bytes (idempotent) without rand/uuid.
//! - update_quick_note reads the previous envelope first (TS readStoredContent does the same);
//!   a note whose body file is missing cannot be updated here (its dedicated recovery path
//!   handles that case).
//!
//! # Integration (one-off work for the lead)
//!
//! 1. crates/lakex-core/src/lib.rs: add "mod quick_write;" and "pub use quick_write::*;"
//!    (until then this file is not compiled, same as write_plane.rs / history_store.rs).
//! 2. src-tauri/src/lib.rs quick-note write commands:
//!      use lakex_core::{CreateQuickNote, QuickWriteStore, UpdateQuickNote};
//!      let store = QuickWriteStore::open_quick_notes_root(&quick_root)?;
//!      let receipt = store.create_quick_note(&CreateQuickNote { .. })?;
//! 3. All DTOs are serde camelCase; the envelope itself stays {version,text,body,images}
//!    byte-for-byte like the .qnote file.
//! 4. QuickWriteError variants map directly to IPC error codes.

use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    paths::workspace_root,
    quick_store::{QuickNoteTag, QUICK_NOTES_DIR, TARGET_KIND_NOTE, TARGET_KIND_QUICK_NOTE},
    store::hash_hex,
    write_plane::is_safe_path_segment,
};

/// src/core/quickNoteModel.ts QUICK_NOTE_VERSION.
pub const QUICK_NOTE_VERSION: i64 = 3;
/// src/core/quickNoteModel.ts MAX_QUICK_NOTE_TEXT_LENGTH.
pub const MAX_QUICK_NOTE_TEXT_LENGTH: usize = 200_000;
/// src/core/quickNoteModel.ts MAX_QUICK_NOTE_BODY_LENGTH.
pub const MAX_QUICK_NOTE_BODY_LENGTH: usize = 4_000_000;
/// src/core/quickNoteTags.ts MAX_QUICK_NOTE_TAGS.
pub const MAX_QUICK_NOTE_TAGS: usize = 20;
/// src/core/quickNoteTags.ts MAX_QUICK_NOTE_TAG_LENGTH (Unicode scalar count).
pub const MAX_QUICK_NOTE_TAG_LENGTH: usize = 32;
/// src/core/quickNoteTags.ts UNTAGGED_FILTER_LABEL (reserved filter state, not a tag name).
pub const UNTAGGED_FILTER_LABEL: &str = "无标签";

/// device_state key: tag ids deleted locally and not yet confirmed absent remotely.
const PENDING_TAG_DELETES_KEY: &str = "tag_deleted";
/// device_state key: local tag-change counter (cloud button "pending sync").
const TAGS_PENDING_KEY: &str = "tags_pending";

pub type QuickWriteResult<T> = std::result::Result<T, QuickWriteError>;

/// Write-plane error; finer than quick_store's read error because user writes validate input.
#[derive(Debug, thiserror::Error)]
pub enum QuickWriteError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("quick note not found: {0}")]
    NotFound(String),
    #[error("quick note already exists: {0}")]
    AlreadyExists(String),
    #[error("invalid quick note id: {0}")]
    InvalidId(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("invalid quick note body: {0}")]
    InvalidBody(String),
    #[error("quick notes database missing: {0}")]
    DatabaseMissing(String),
    #[error("quick note database mutex poisoned")]
    MutexPoisoned,
}

/// One entry of the envelope's images list (TS StoredQuickNoteImage without url).
///
/// Field order and camelCase names match serialized .qnote bytes, so a rewrite stays
/// byte-identical for the same logical content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteImageMeta {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub size: i64,
    pub hash: String,
}

/// .qnote body envelope (items/{id}.qnote): {version, text, body, images}.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickNoteEnvelope {
    pub version: i64,
    pub text: String,
    pub body: String,
    pub images: Vec<QuickNoteImageMeta>,
}

impl QuickNoteEnvelope {
    /// Model-level validation shared by input and persisted bytes; Err = message.
    fn validate(&self) -> std::result::Result<(), String> {
        if self.version != QUICK_NOTE_VERSION {
            return Err(format!(
                "小记内容版本无效: {}（期望 {QUICK_NOTE_VERSION}）",
                self.version
            ));
        }
        if self.text.chars().count() > MAX_QUICK_NOTE_TEXT_LENGTH {
            return Err("小记正文过长".to_string());
        }
        if self.body.chars().count() > MAX_QUICK_NOTE_BODY_LENGTH {
            return Err("小记正文过长".to_string());
        }
        if self.text.trim().is_empty() && self.images.is_empty() {
            return Err("请至少记录文字、一张图片或一个附件".to_string());
        }
        validate_images(&self.images)
    }
}

/// create_quick_note input. id is supplied by the caller (same contract as the TS store after
/// id generation), body may be omitted for plain-text-only callers.
#[derive(Debug, Clone)]
pub struct CreateQuickNote<'a> {
    pub id: &'a str,
    /// Plain-text mirror (preview / search / mobile input).
    pub text: &'a str,
    /// Lake HTML body; None or blank means "synthesize paragraphs from text".
    pub body: Option<&'a str>,
    /// Asset metadata referenced by the body (filtered like TS: only filenames present in body).
    pub images: &'a [QuickNoteImageMeta],
    /// Tag ids to link (empty = no tags).
    pub tag_ids: &'a [String],
}

/// update_quick_note input. None tag_ids = leave the relation untouched (save does not carry
/// tags in TS; this slice allows an optional combined write for the adapter).
#[derive(Debug, Clone)]
pub struct UpdateQuickNote<'a> {
    pub text: &'a str,
    pub body: Option<&'a str>,
    pub images: &'a [QuickNoteImageMeta],
    pub tag_ids: Option<&'a [String]>,
}

/// Result of a body/row write: the post-write DB projection (no body read).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteWriteReceipt {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub preview_text: String,
    pub image_count: i64,
    pub content_hash: String,
    pub tag_ids: Vec<String>,
    pub tags_updated_at: String,
}

/// Result of a relation write (set_quick_note_tags / set_note_tags).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagLinksReceipt {
    pub target_kind: String,
    pub target_id: String,
    pub tag_ids: Vec<String>,
    pub tags_updated_at: String,
}

/// Result of delete_tag: links cleared across every target kind + local pending-delete record.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTagOutcome {
    pub id: String,
    /// tag_links rows removed (one per affected target; PK is (kind, target, tag)).
    pub removed_links: usize,
    pub pending_deletes: Vec<String>,
}

/// Write handle over one Quick Notes database (RW + WAL).
#[derive(Debug)]
pub struct QuickWriteStore {
    root: PathBuf,
    db_path: PathBuf,
    items_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl QuickWriteStore {
    /// Open from the desktop data root: <data_root>/workspace-default/quick-notes.
    pub fn open(data_root: &Path) -> QuickWriteResult<Self> {
        Self::open_workspace(&workspace_root(data_root))
    }

    /// Open from an explicit workspace root.
    pub fn open_workspace(workspace_root: &Path) -> QuickWriteResult<Self> {
        Self::open_quick_notes_root(&workspace_root.join(QUICK_NOTES_DIR))
    }

    /// Open from an explicit quick-notes directory (tests, backups, future layouts).
    ///
    /// The schema must already exist (schema creation belongs to the app's migration step);
    /// a missing database is reported, never created here.
    pub fn open_quick_notes_root(root: &Path) -> QuickWriteResult<Self> {
        let root = root.to_path_buf();
        let db_path = root.join("metadata.sqlite3");
        if !db_path.exists() {
            return Err(QuickWriteError::DatabaseMissing(db_path.display().to_string()));
        }
        let items_dir = root.join("items");
        fs::create_dir_all(&items_dir)?;
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // WAL keeps the read-only QuickStore connection usable while this writer holds the
        // write lock. Some filesystems refuse WAL; the desktop app tolerates that too
        // (better-sqlite3 pragma result is ignored), so only the request is logged by SQLite.
        let _mode: String = conn
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .unwrap_or_default();
        conn.pragma_update(None, "foreign_keys", true)?;
        Ok(Self {
            root,
            db_path,
            items_dir,
            conn: Mutex::new(conn),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn items_dir(&self) -> &Path {
        &self.items_dir
    }

    /// items/{id}.qnote (validates the id, so it cannot escape items/).
    pub fn body_path(&self, id: &str) -> QuickWriteResult<PathBuf> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        Ok(self.items_dir.join(format!("{id}.qnote")))
    }

    /// Used by the purge slice (TODO); kept here so paths have a single source.
    #[allow(dead_code)]
    fn assets_dir(&self) -> PathBuf {
        self.root.join("assets")
    }

    fn lock(&self) -> QuickWriteResult<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| QuickWriteError::MutexPoisoned)
    }

    /// Create a quick note: envelope file (staged, promoted after commit), quick_notes row,
    /// asset rows and tag links in one DB transaction.
    pub fn create_quick_note(
        &self,
        input: &CreateQuickNote<'_>,
    ) -> QuickWriteResult<QuickNoteWriteReceipt> {
        if !is_safe_path_segment(input.id) {
            return Err(QuickWriteError::InvalidId(input.id.to_string()));
        }
        let tag_ids = normalize_quick_note_tag_ids(input.tag_ids)?;
        let envelope = build_content(input.id, input.text, input.body, input.images)?;
        let encoded = encode_envelope(&envelope)?;
        let content_hash = hash_hex(encoded.as_bytes());
        let preview = preview_text(&envelope.text, envelope.images.len());
        let image_count = envelope.images.len() as i64;
        let now = now_iso();
        let item_path = self.body_path(input.id)?;
        let staged = StagedBody::write(&item_path, encoded.as_bytes())?;

        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        if quick_note_exists(&tx, input.id)? {
            return Err(QuickWriteError::AlreadyExists(input.id.to_string()));
        }
        assert_tags_exist(&tx, &tag_ids)?;
        tx.execute(
            "INSERT INTO quick_notes(id,created_at,updated_at,preview_text,image_count,content_hash,is_dirty,is_conflict) \
             VALUES(?1,?2,?2,?3,?4,?5,1,0)",
            params![input.id, now, preview, image_count, content_hash],
        )?;
        replace_assets(&tx, input.id, &envelope.images)?;
        if !tag_ids.is_empty() {
            write_links(&tx, TARGET_KIND_QUICK_NOTE, input.id, &tag_ids)?;
            upsert_link_version(&tx, TARGET_KIND_QUICK_NOTE, input.id, &now)?;
            bump_tags_pending(&tx);
        }
        tx.commit()?;
        staged.promote(&item_path)?;
        receipt_of(&conn, input.id)
    }

    /// Update a quick note: keeps created_at, advances updated_at only when content changed
    /// (same rule as savePipeline.ts), rewrites body + asset rows, optionally replaces links.
    pub fn update_quick_note(
        &self,
        id: &str,
        input: &UpdateQuickNote<'_>,
    ) -> QuickWriteResult<QuickNoteWriteReceipt> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        let tag_ids = match input.tag_ids {
            Some(ids) => Some(normalize_quick_note_tag_ids(ids)?),
            None => None,
        };
        let envelope = build_content(id, input.text, input.body, input.images)?;
        let encoded = encode_envelope(&envelope)?;
        let content_hash = hash_hex(encoded.as_bytes());
        let preview = preview_text(&envelope.text, envelope.images.len());
        let image_count = envelope.images.len() as i64;
        let item_path = self.body_path(id)?;

        let mut conn = self.lock()?;
        let previous_updated_at: String = conn
            .query_row("SELECT updated_at FROM quick_notes WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or_else(|| QuickWriteError::NotFound(id.to_string()))?;
        // Same rule as TS: update reads the previous body (missing/invalid body cannot be
        // updated here; the missing-body recovery path owns that case).
        let previous = read_envelope(&item_path)?;
        let now = now_iso();
        let effective_updated_at = if same_content(&previous, &envelope) {
            previous_updated_at
        } else {
            now.clone()
        };
        let staged = StagedBody::write(&item_path, encoded.as_bytes())?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE quick_notes SET updated_at=?1,preview_text=?2,image_count=?3,content_hash=?4,is_dirty=1,is_conflict=0 \
             WHERE id=?5",
            params![effective_updated_at, preview, image_count, content_hash, id],
        )?;
        replace_assets(&tx, id, &envelope.images)?;
        if let Some(tag_ids) = tag_ids {
            assert_tags_exist(&tx, &tag_ids)?;
            let before = link_ids(&tx, TARGET_KIND_QUICK_NOTE, id)?;
            write_links(&tx, TARGET_KIND_QUICK_NOTE, id, &tag_ids)?;
            upsert_link_version(&tx, TARGET_KIND_QUICK_NOTE, id, &now)?;
            if before != tag_ids {
                bump_tags_pending(&tx);
            }
        }
        tx.commit()?;
        staged.promote(&item_path)?;
        receipt_of(&conn, id)
    }

    /// Replace the tag set of one quick note + bump its relation version (TS setQuickNoteTags).
    pub fn set_quick_note_tags(
        &self,
        id: &str,
        tag_ids: &[String],
    ) -> QuickWriteResult<TagLinksReceipt> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        let tag_ids = normalize_quick_note_tag_ids(tag_ids)?;
        let mut conn = self.lock()?;
        if !quick_note_exists(&conn, id)? {
            return Err(QuickWriteError::NotFound(format!("小记不存在: {id}")));
        }
        assert_tags_exist(&conn, &tag_ids)?;
        let before = link_ids(&conn, TARGET_KIND_QUICK_NOTE, id)?;
        let now = now_iso();
        let tx = conn.transaction()?;
        write_links(&tx, TARGET_KIND_QUICK_NOTE, id, &tag_ids)?;
        // setForNote always bumps the version, even when the set is unchanged.
        upsert_link_version(&tx, TARGET_KIND_QUICK_NOTE, id, &now)?;
        if before != tag_ids {
            bump_tags_pending(&tx);
        }
        tx.commit()?;
        Ok(TagLinksReceipt {
            target_kind: TARGET_KIND_QUICK_NOTE.to_string(),
            target_id: id.to_string(),
            tag_ids,
            tags_updated_at: now,
        })
    }

    /// Replace document tag relations (target_kind = "note") in the same database.
    ///
    /// Document rows live in the workspace database, so no quick_notes row is required here
    /// (TS set_note_tags behaves the same). Tag existence is validated against this DB's
    /// directory, which is the single source of tag names (261107 migration).
    pub fn set_note_tags(
        &self,
        note_id: &str,
        tag_ids: &[String],
    ) -> QuickWriteResult<TagLinksReceipt> {
        if note_id.is_empty() {
            return Err(QuickWriteError::InvalidInput("文档 id 无效".to_string()));
        }
        let tag_ids = normalize_quick_note_tag_ids(tag_ids)?;
        let mut conn = self.lock()?;
        assert_tags_exist(&conn, &tag_ids)?;
        let before = link_ids(&conn, TARGET_KIND_NOTE, note_id)?;
        let now = now_iso();
        let tx = conn.transaction()?;
        write_links(&tx, TARGET_KIND_NOTE, note_id, &tag_ids)?;
        upsert_link_version(&tx, TARGET_KIND_NOTE, note_id, &now)?;
        if before != tag_ids {
            bump_tags_pending(&tx);
        }
        tx.commit()?;
        Ok(TagLinksReceipt {
            target_kind: TARGET_KIND_NOTE.to_string(),
            target_id: note_id.to_string(),
            tag_ids,
            tags_updated_at: now,
        })
    }

    /// Idempotent tag creation: an existing tag with the same name wins; otherwise the id is
    /// derived from the name (same id on every device) and appended to the local sort order.
    pub fn create_tag(&self, name: &str) -> QuickWriteResult<QuickNoteTag> {
        let name = normalize_tag_name(name)?;
        let id = tag_id_for_name(&name);
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        if let Some(existing) = query_tag_by_name(&tx, &name)? {
            return Ok(existing);
        }
        if tag_exists(&tx, &id)? {
            return Err(QuickWriteError::InvalidInput(format!(
                "标签“{name}”与已有标签的 ID 冲突，请先给已有标签改名"
            )));
        }
        let now = now_iso();
        let sort_order = next_sort_order(&tx)?;
        tx.execute(
            "INSERT INTO tags(id,name,sort_order,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
            params![id, name, sort_order, now],
        )?;
        // Re-creating a tag with a formerly deleted derived id revokes the local delete intent,
        // otherwise the next merge would delete the fresh row again (TS ensure()).
        settle_pending_deletes(&tx, std::slice::from_ref(&id))?;
        bump_tags_pending(&tx);
        tx.commit()?;
        Ok(QuickNoteTag {
            id,
            name,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    /// Rename a tag (the only mutable field; directory order stays device-local).
    pub fn update_tag(&self, id: &str, name: &str) -> QuickWriteResult<QuickNoteTag> {
        let name = normalize_tag_name(name)?;
        let mut conn = self.lock()?;
        let current: Option<(String, String)> = conn
            .query_row("SELECT name,created_at FROM tags WHERE id=?1", [id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let Some((current_name, created_at)) = current else {
            return Err(QuickWriteError::NotFound(format!("标签不存在或已删除: {id}")));
        };
        if name != current_name {
            let clash: Option<String> = conn
                .query_row(
                    "SELECT id FROM tags WHERE name=?1 AND id<>?2",
                    params![name, id],
                    |row| row.get(0),
                )
                .optional()?;
            if clash.is_some() {
                return Err(QuickWriteError::InvalidInput(format!(
                    "已存在同名标签“{name}”，请改用合并"
                )));
            }
        }
        let now = now_iso();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE tags SET name=?1, updated_at=?2 WHERE id=?3",
            params![name, now, id],
        )?;
        if name != current_name {
            bump_tags_pending(&tx);
        }
        tx.commit()?;
        Ok(QuickNoteTag {
            id: id.to_string(),
            name,
            created_at,
            updated_at: now,
        })
    }

    /// Delete a tag = absence (261105): physically delete the directory row, clear its links
    /// and relation versions on every target kind, and record the id in the device-local
    /// pending-delete list so a remote resend cannot revive it.

    pub fn reorder_tags(&self, ids: &[String]) -> QuickWriteResult<Vec<QuickNoteTag>> {
        let mut conn = self.lock()?;
        let mut seen = HashSet::new();
        for id in ids {
            if !seen.insert(id) {
                return Err(QuickWriteError::InvalidInput("标签顺序包含重复项".to_string()));
            }
            if !conn.query_row("SELECT EXISTS(SELECT 1 FROM tags WHERE id=?1)", [id], |row| row.get::<_, bool>(0))? {
                return Err(QuickWriteError::NotFound(format!("标签不存在或已删除: {id}")));
            }
        }
        let tx = conn.transaction()?;
        let now = now_iso();
        for (index, id) in ids.iter().enumerate() {
            tx.execute("UPDATE tags SET sort_order=?1,updated_at=?2 WHERE id=?3", params![index as i64, &now, id])?;
        }
        tx.execute("INSERT INTO device_state(key,value) VALUES('quick_tags_manual_order','1') ON CONFLICT(key) DO UPDATE SET value='1'", [])?;
        tx.commit()?;
        let mut stmt = conn.prepare("SELECT id,name,created_at,updated_at FROM tags ORDER BY sort_order,name")?;
        let rows = stmt.query_map([], |row| Ok(QuickNoteTag { id: row.get(0)?, name: row.get(1)?, created_at: row.get(2)?, updated_at: row.get(3)? }))?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(QuickWriteError::Sqlite)
    }

    pub fn merge_tags(&self, source_id: &str, target_id: &str) -> QuickWriteResult<(usize, usize)> {
        if source_id == target_id {
            return Err(QuickWriteError::InvalidInput("不能合并到自身".to_string()));
        }
        let mut conn = self.lock()?;
        for id in [source_id, target_id] {
            if !conn.query_row("SELECT EXISTS(SELECT 1 FROM tags WHERE id=?1)", [id], |row| row.get::<_, bool>(0))? {
                return Err(QuickWriteError::NotFound(format!("标签不存在或已删除: {id}")));
            }
        }
        let targets: Vec<(String, String, i64)> = {
            let mut stmt = conn.prepare("SELECT target_kind,target_id,position FROM tag_links WHERE tag_id=?1")?;
            let rows = stmt.query_map([source_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let tx = conn.transaction()?;
        let now = now_iso();
        let mut updated = 0usize;
        for (kind, target, position) in &targets {
            tx.execute(
                "INSERT OR IGNORE INTO tag_links(target_kind,target_id,tag_id,position) VALUES(?1,?2,?3,?4)",
                params![kind, target, target_id, position],
            )?;
            upsert_link_version(&tx, kind, target, &now)?;
            updated += 1;
        }
        tx.execute("DELETE FROM tag_links WHERE tag_id=?1", [source_id])?;
        tx.execute("DELETE FROM tag_link_versions WHERE target_kind='tag' AND target_id=?1", [source_id])?;
        tx.execute("DELETE FROM tags WHERE id=?1", [source_id])?;
        add_pending_deletes(&tx, &[source_id.to_string()])?;
        bump_tags_pending(&tx);
        tx.commit()?;
        Ok((updated, 0))
    }

    pub fn delete_tag(&self, id: &str) -> QuickWriteResult<DeleteTagOutcome> {
        let mut conn = self.lock()?;
        let exists: Option<i64> = conn
            .query_row("SELECT 1 FROM tags WHERE id=?1", [id], |row| row.get(0))
            .optional()?;
        if exists.is_none() {
            return Err(QuickWriteError::NotFound(format!("标签不存在或已删除: {id}")));
        }
        let targets: Vec<(String, String)> = {
            let mut stmt =
                conn.prepare("SELECT target_kind, target_id FROM tag_links WHERE tag_id=?1")?;
            let rows = stmt.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM tag_links WHERE tag_id=?1", [id])?;
        for (kind, target) in &targets {
            tx.execute(
                "DELETE FROM tag_link_versions WHERE target_kind=?1 AND target_id=?2",
                params![kind, target],
            )?;
        }
        tx.execute("DELETE FROM tags WHERE id=?1", [id])?;
        let pending = add_pending_deletes(&tx, &[id.to_string()])?;
        bump_tags_pending(&tx);
        tx.commit()?;
        Ok(DeleteTagOutcome {
            id: id.to_string(),
            removed_links: targets.len(),
            pending_deletes: pending,
        })
    }
}

/// Staged body file: written next to the target as .{name}.tmp and removed on early return.
struct StagedBody {
    path: PathBuf,
    promoted: bool,
}

impl StagedBody {
    fn write(item_path: &Path, bytes: &[u8]) -> QuickWriteResult<Self> {
        let parent = item_path
            .parent()
            .ok_or_else(|| QuickWriteError::InvalidInput("小记正文路径无效".to_string()))?;
        fs::create_dir_all(parent)?;
        let file_name = item_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| QuickWriteError::InvalidInput("小记正文文件名无效".to_string()))?;
        let path = parent.join(format!(".{file_name}.tmp"));
        fs::write(&path, bytes)?;
        Ok(Self {
            path,
            promoted: false,
        })
    }

    fn promote(mut self, target: &Path) -> QuickWriteResult<()> {
        // Windows rename does not replace an existing target; Unix rename is an atomic replace.
        if cfg!(windows) && target.exists() {
            let _ = fs::remove_file(target);
        }
        match fs::rename(&self.path, target) {
            Ok(()) => {
                self.promoted = true;
                Ok(())
            }
            Err(error) => Err(QuickWriteError::Io(error)),
        }
    }
}

impl Drop for StagedBody {
    fn drop(&mut self) {
        if !self.promoted {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Validate + normalize user input into the envelope that will be written to disk.
fn build_content(
    note_id: &str,
    text: &str,
    body: Option<&str>,
    images: &[QuickNoteImageMeta],
) -> QuickWriteResult<QuickNoteEnvelope> {
    let explicit_body = body.filter(|value| !value.trim().is_empty());
    let (body, images) = match explicit_body {
        Some(value) => {
            // TS keeps only assets whose filename appears in the body (editor removed the card
            // => the metadata must not be registered).
            let kept = images
                .iter()
                .filter(|image| value.contains(&image.filename))
                .cloned()
                .collect::<Vec<_>>();
            (value.to_string(), kept)
        }
        None => {
            if !images.is_empty() {
                return Err(QuickWriteError::InvalidInput(
                    "提供小记资源时必须同时提供引用它们的正文（body）".to_string(),
                ));
            }
            (synthesize_body(note_id, text), Vec::new())
        }
    };
    let envelope = QuickNoteEnvelope {
        version: QUICK_NOTE_VERSION,
        text: text.to_string(),
        body,
        images,
    };
    envelope.validate().map_err(QuickWriteError::InvalidInput)?;
    Ok(envelope)
}

/// Serialize exactly like TS serializeQuickNoteContent: JSON.stringify(content, null, 2) + "\n".
fn encode_envelope(envelope: &QuickNoteEnvelope) -> QuickWriteResult<String> {
    let mut encoded = serde_json::to_string_pretty(envelope)
        .map_err(|error| QuickWriteError::InvalidInput(format!("小记正文序列化失败: {error}")))?;
    encoded.push('\n');
    Ok(encoded)
}

/// Read + validate an existing body file.
fn read_envelope(path: &Path) -> QuickWriteResult<QuickNoteEnvelope> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(QuickWriteError::NotFound(format!(
                "小记正文文件缺失: {}",
                path.display()
            )));
        }
        Err(error) => return Err(QuickWriteError::Io(error)),
    };
    let envelope: QuickNoteEnvelope = serde_json::from_slice(&bytes)
        .map_err(|error| QuickWriteError::InvalidBody(format!("{}: {error}", path.display())))?;
    envelope
        .validate()
        .map_err(|message| QuickWriteError::InvalidBody(format!("{}: {message}", path.display())))?;
    Ok(envelope)
}

fn same_content(left: &QuickNoteEnvelope, right: &QuickNoteEnvelope) -> bool {
    left.text == right.text && left.body == right.body && left.images == right.images
}

/// TS previewQuickNote: collapse whitespace, first 120 chars, "[图片]" when text is empty.
fn preview_text(text: &str, image_count: usize) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !compact.is_empty() {
        compact.chars().take(120).collect()
    } else if image_count > 0 {
        "[图片]".to_string()
    } else {
        String::new()
    }
}

/// Plain-text mirror -> Lake paragraphs (one physical line per paragraph, like TS
/// quickNoteBodyFromTextAndImages; media cards need a caller-provided body).
fn synthesize_body(note_id: &str, text: &str) -> String {
    let mut out = String::new();
    for (index, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let paragraph_id = synthetic_paragraph_id(note_id, index);
        if line.is_empty() {
            out.push_str(&format!(
                "<p data-lake-id=\"{paragraph_id}\" id=\"{paragraph_id}\" class=\"ne-p\"><br /></p>"
            ));
        } else {
            let text_id = format!("{paragraph_id}-text");
            out.push_str(&format!(
                "<p data-lake-id=\"{paragraph_id}\" id=\"{paragraph_id}\" class=\"ne-p\"><span data-lake-id=\"{text_id}\" id=\"{text_id}\">{}</span></p>",
                escape_html(line)
            ));
        }
    }
    out
}

/// Deterministic paragraph id (no rand dependency): same note + line => same bytes.
fn synthetic_paragraph_id(note_id: &str, index: usize) -> String {
    let digest = hash_hex(format!("{note_id}:{index}").as_bytes());
    format!("u{}", &digest[..10])
}

/// TS escapeLakeHtml (minimal set used by kernel-written paragraphs).
fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            other => out.push(other),
        }
    }
    out
}

fn validate_images(images: &[QuickNoteImageMeta]) -> std::result::Result<(), String> {
    let mut ids = HashSet::new();
    let mut filenames = HashSet::new();
    for image in images {
        if !is_safe_path_segment(&image.id) || !ids.insert(image.id.as_str()) {
            return Err("小记资源 id 无效或重复".to_string());
        }
        if !is_safe_path_segment(&image.filename) || !filenames.insert(image.filename.as_str()) {
            return Err("小记资源文件名无效或重复".to_string());
        }
        if !is_safe_asset_mime(&image.mime_type) {
            return Err("小记资源 MIME 无效".to_string());
        }
        let is_image = is_quick_note_image_mime(&image.mime_type);
        if !is_image && (image.width.is_some() || image.height.is_some()) {
            return Err("非图片资源不能带像素尺寸".to_string());
        }
        if image.size <= 0 {
            return Err("小记资源大小无效".to_string());
        }
        if !is_sha256_hex(&image.hash) {
            return Err("小记资源哈希无效".to_string());
        }
        for dimension in [image.width, image.height].into_iter().flatten() {
            if dimension <= 0 {
                return Err("图片尺寸无效".to_string());
            }
        }
    }
    Ok(())
}

fn is_quick_note_image_mime(value: &str) -> bool {
    matches!(
        value,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif"
    )
}

/// TS isSafeAssetMime: type/subtype, length 1..=120, restricted token characters.
fn is_safe_asset_mime(value: &str) -> bool {
    if value.is_empty() || value.len() > 120 {
        return false;
    }
    let mut parts = value.split('/');
    let (Some(main), Some(sub), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    fn token(part: &str) -> bool {
        let mut chars = part.chars();
        match chars.next() {
            Some(first) if first.is_ascii_alphanumeric() => {}
            _ => return false,
        }
        chars.all(|ch| {
            ch.is_ascii_alphanumeric() || matches!(ch, '!' | '#' | '$' | '&' | '^' | '_' | '.' | '+' | '-')
        })
    }
    token(main) && token(sub)
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|ch| matches!(ch, '0'..='9' | 'a'..='f'))
}

/// TS QUICK_NOTE_TAG_ID_RE: t_ + 16 lowercase hex chars.
pub fn is_quick_note_tag_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("t_") else {
        return false;
    };
    rest.len() == 16 && rest.chars().all(|ch| matches!(ch, '0'..='9' | 'a'..='f'))
}

/// TS normalizeQuickNoteTagIds: validate shape, dedupe preserving order, cap per target.
pub fn normalize_quick_note_tag_ids(tag_ids: &[String]) -> QuickWriteResult<Vec<String>> {
    let mut unique: Vec<String> = Vec::with_capacity(tag_ids.len());
    for id in tag_ids {
        if !is_quick_note_tag_id(id) {
            return Err(QuickWriteError::InvalidInput(format!("小记标签 ID 无效: {id}")));
        }
        if unique.iter().any(|existing| existing == id) {
            continue;
        }
        unique.push(id.clone());
    }
    if unique.len() > MAX_QUICK_NOTE_TAGS {
        return Err(QuickWriteError::InvalidInput(format!(
            "每条小记最多 {MAX_QUICK_NOTE_TAGS} 个标签"
        )));
    }
    Ok(unique)
}

/// TS normalizeQuickNoteTag: NFC (not available here, see module docs), trim, collapse
/// whitespace, reserved label, scalar-count length.
fn normalize_tag_name(raw: &str) -> QuickWriteResult<String> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err(QuickWriteError::InvalidInput("标签名不能为空".to_string()));
    }
    if name == UNTAGGED_FILTER_LABEL {
        return Err(QuickWriteError::InvalidInput(format!(
            "“{UNTAGGED_FILTER_LABEL}”是筛选状态，不能作为标签名"
        )));
    }
    if name.chars().count() > MAX_QUICK_NOTE_TAG_LENGTH {
        return Err(QuickWriteError::InvalidInput(format!(
            "标签名不能超过 {MAX_QUICK_NOTE_TAG_LENGTH} 个字符"
        )));
    }
    Ok(name)
}

/// TS quickNoteTagId: t_ + first 16 hex chars of sha256(UTF-8 name).
pub fn tag_id_for_name(name: &str) -> String {
    let digest = hash_hex(name.as_bytes());
    format!("t_{}", &digest[..16])
}

fn quick_note_exists(conn: &Connection, id: &str) -> QuickWriteResult<bool> {
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM quick_notes WHERE id=?1", [id], |row| row.get(0))
        .optional()?;
    Ok(found.is_some())
}

fn tag_exists(conn: &Connection, id: &str) -> QuickWriteResult<bool> {
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM tags WHERE id=?1", [id], |row| row.get(0))
        .optional()?;
    Ok(found.is_some())
}

fn query_tag_by_name(conn: &Connection, name: &str) -> QuickWriteResult<Option<QuickNoteTag>> {
    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT id,name,created_at,updated_at FROM tags WHERE name=?1 ORDER BY created_at LIMIT 1",
            [name],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    Ok(row.map(|(id, name, created_at, updated_at)| QuickNoteTag {
        id,
        name,
        created_at,
        updated_at,
    }))
}

fn next_sort_order(conn: &Connection) -> QuickWriteResult<i64> {
    let max: i64 = conn.query_row("SELECT IFNULL(MAX(sort_order), -1) FROM tags", [], |row| {
        row.get(0)
    })?;
    Ok(max + 1)
}

/// Replace the asset projection of one note (quick_note_assets mirrors envelope.images).
fn replace_assets(
    conn: &Connection,
    note_id: &str,
    images: &[QuickNoteImageMeta],
) -> QuickWriteResult<()> {
    conn.execute("DELETE FROM quick_note_assets WHERE quick_note_id=?1", [note_id])?;
    let mut stmt = conn.prepare(
        "INSERT INTO quick_note_assets(id,quick_note_id,filename,mime_type,width,height,size,content_hash) \
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
    )?;
    for image in images {
        stmt.execute(params![
            image.id,
            note_id,
            image.filename,
            image.mime_type,
            image.width,
            image.height,
            image.size,
            image.hash
        ])?;
    }
    Ok(())
}

fn link_ids(conn: &Connection, kind: &str, target_id: &str) -> QuickWriteResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT tag_id FROM tag_links WHERE target_kind=?1 AND target_id=?2 ORDER BY position, tag_id",
    )?;
    let rows = stmt.query_map(params![kind, target_id], |row| row.get::<_, String>(0))?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn link_version(conn: &Connection, kind: &str, target_id: &str) -> QuickWriteResult<String> {
    let row: Option<String> = conn
        .query_row(
            "SELECT links_updated_at FROM tag_link_versions WHERE target_kind=?1 AND target_id=?2",
            params![kind, target_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(row.unwrap_or_default())
}

fn write_links(
    conn: &Connection,
    kind: &str,
    target_id: &str,
    tag_ids: &[String],
) -> QuickWriteResult<()> {
    conn.execute(
        "DELETE FROM tag_links WHERE target_kind=?1 AND target_id=?2",
        params![kind, target_id],
    )?;
    let mut stmt = conn.prepare(
        "INSERT OR IGNORE INTO tag_links(target_kind,target_id,tag_id,position) VALUES(?1,?2,?3,?4)",
    )?;
    for (position, tag_id) in tag_ids.iter().enumerate() {
        stmt.execute(params![kind, target_id, tag_id, position as i64])?;
    }
    Ok(())
}

fn upsert_link_version(
    conn: &Connection,
    kind: &str,
    target_id: &str,
    at: &str,
) -> QuickWriteResult<()> {
    conn.execute(
        "INSERT INTO tag_link_versions(target_kind,target_id,links_updated_at) VALUES(?1,?2,?3) \
         ON CONFLICT(target_kind,target_id) DO UPDATE SET links_updated_at=excluded.links_updated_at",
        params![kind, target_id, at],
    )?;
    Ok(())
}

fn assert_tags_exist(conn: &Connection, tag_ids: &[String]) -> QuickWriteResult<()> {
    if tag_ids.is_empty() {
        return Ok(());
    }
    let placeholders = (1..=tag_ids.len())
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!("SELECT COUNT(*) FROM tags WHERE id IN ({placeholders})");
    let count: i64 = conn.query_row(&sql, params_from_iter(tag_ids.iter()), |row| row.get(0))?;
    if count != tag_ids.len() as i64 {
        return Err(QuickWriteError::InvalidInput("标签不存在或已删除".to_string()));
    }
    Ok(())
}

/// Build the post-write projection (DB only, never reads the body file).
fn receipt_of(conn: &Connection, id: &str) -> QuickWriteResult<QuickNoteWriteReceipt> {
    let row: Option<(String, String, String, i64, String)> = conn
        .query_row(
            "SELECT created_at,updated_at,preview_text,image_count,content_hash FROM quick_notes WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    let (created_at, updated_at, preview_text, image_count, content_hash) =
        row.ok_or_else(|| QuickWriteError::NotFound(id.to_string()))?;
    Ok(QuickNoteWriteReceipt {
        id: id.to_string(),
        created_at,
        updated_at,
        preview_text,
        image_count,
        content_hash,
        tag_ids: link_ids(conn, TARGET_KIND_QUICK_NOTE, id)?,
        tags_updated_at: link_version(conn, TARGET_KIND_QUICK_NOTE, id)?,
    })
}

/// device_state.tags_pending counter (+1 per local tag mutation); failure never blocks.
fn bump_tags_pending(conn: &Connection) {
    let current: Option<String> = conn
        .query_row(
            "SELECT value FROM device_state WHERE key=?1",
            [TAGS_PENDING_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let next = current
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(0)
        + 1;
    let _ = conn.execute(
        "INSERT INTO device_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![TAGS_PENDING_KEY, next.to_string()],
    );
}

fn read_pending_deletes(conn: &Connection) -> QuickWriteResult<Vec<String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM device_state WHERE key=?1",
            [PENDING_TAG_DELETES_KEY],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let Ok(values) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
        return Ok(Vec::new());
    };
    let mut ids: Vec<String> = values
        .iter()
        .filter_map(|value| value.as_str())
        .filter(|value| is_quick_note_tag_id(value))
        .map(str::to_string)
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn write_pending_deletes(conn: &Connection, ids: &[String]) -> QuickWriteResult<()> {
    if ids.is_empty() {
        conn.execute(
            "DELETE FROM device_state WHERE key=?1",
            [PENDING_TAG_DELETES_KEY],
        )?;
        return Ok(());
    }
    let encoded = serde_json::to_string(ids)
        .map_err(|error| QuickWriteError::InvalidInput(format!("待删标签序列化失败: {error}")))?;
    conn.execute(
        "INSERT INTO device_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![PENDING_TAG_DELETES_KEY, encoded],
    )?;
    Ok(())
}

/// Append ids to the device-local pending-delete list (idempotent); returns the new list.
fn add_pending_deletes(conn: &Connection, ids: &[String]) -> QuickWriteResult<Vec<String>> {
    let mut pending = read_pending_deletes(conn)?;
    for id in ids {
        if is_quick_note_tag_id(id) && !pending.contains(id) {
            pending.push(id.clone());
        }
    }
    pending.sort();
    pending.dedup();
    write_pending_deletes(conn, &pending)?;
    Ok(pending)
}

/// Remove ids from the pending-delete list (re-created same-name tag revokes the intent).
fn settle_pending_deletes(conn: &Connection, ids: &[String]) -> QuickWriteResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let pending = read_pending_deletes(conn)?;
    let kept: Vec<String> = pending.iter().filter(|id| !ids.contains(id)).cloned().collect();
    if kept.len() == pending.len() {
        return Ok(());
    }
    write_pending_deletes(conn, &kept)
}

impl QuickWriteStore {
    /// Record a quick-note -> document conversion in the quick-note database.
    pub fn record_quick_conversion(&self, quick_note_id: &str, target_note_id: &str, target_notebook_id: &str) -> QuickWriteResult<()> {
        let now = now_iso();
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        tx.execute("UPDATE quick_note_deleted SET conversion_target_note_id=?2, updated_at=?3 WHERE id=?1", params![quick_note_id, target_note_id, now])?;
        tx.execute("INSERT OR REPLACE INTO quick_note_conversions(source_quick_note_id,target_note_id,target_notebook_id,state,created_at,updated_at) VALUES(?1,?2,?3,'complete',?4,?4)", params![quick_note_id, target_note_id, target_notebook_id, now])?;
        tx.commit()?;
        Ok(())
    }

    /// Restore a quick note body from the cloud mirror (quick notes have no local history).
    pub fn restore_quick_note_from_remote(&self, id: &str, bytes: &[u8], content_hash: &str) -> QuickWriteResult<()> {
        if !is_safe_path_segment(id) { return Err(QuickWriteError::InvalidId(id.to_string())); }
        let envelope: QuickNoteEnvelope = serde_json::from_slice(bytes).map_err(|error| QuickWriteError::InvalidBody(error.to_string()))?;
        envelope.validate().map_err(QuickWriteError::InvalidBody)?;
        let path = self.body_path(id)?;
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        fs::write(&path, bytes)?;
        let now = now_iso();
        let preview = preview_text(&envelope.text, envelope.images.len());
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        tx.execute("UPDATE quick_notes SET content_hash=?2,preview_text=?3,image_count=?4,is_dirty=0,cloud_deleted=0,restore_pending_at=?5,updated_at=?5 WHERE id=?1", params![id, content_hash, preview, envelope.images.len() as i64, now])?;
        replace_assets(&tx, id, &envelope.images)?;
        tx.commit()?;
        Ok(())
    }

    /// Soft-delete: move to tombstone, keep body/assets/tag links for restore.
    pub fn delete_quick_note(&self, id: &str) -> QuickWriteResult<()> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let row: Option<(String, String)> = tx
            .query_row("SELECT created_at,updated_at FROM quick_notes WHERE id=?1", [id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        if let Some((created, updated)) = row {
            tx.execute("DELETE FROM quick_note_assets WHERE quick_note_id=?1", [id])?;
            tx.execute("DELETE FROM quick_notes WHERE id=?1", [id])?;
            tx.execute(
                "INSERT OR REPLACE INTO quick_note_deleted(id,created_at,updated_at,deleted_at,conversion_target_note_id,ready_to_sync,purged_at,cloud_deleted) VALUES(?1,?2,?3,?4,NULL,1,NULL,0)",
                params![id, created, updated, now_iso()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Restore from tombstone. The body file must still exist and be a valid envelope.
    pub fn restore_quick_note(&self, id: &str) -> QuickWriteResult<QuickNoteWriteReceipt> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        let mut conn = self.lock()?;
        let (created, conversion_target, purged): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT created_at,conversion_target_note_id,purged_at FROM quick_note_deleted WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
            .ok_or_else(|| QuickWriteError::NotFound(id.to_string()))?;
        if conversion_target.is_some() {
            return Err(QuickWriteError::InvalidInput("这是已转换的小记，不能恢复".to_string()));
        }
        if purged.is_some() {
            return Err(QuickWriteError::InvalidInput("小记已彻底删除".to_string()));
        }
        let path = self.body_path(id)?;
        let bytes = fs::read(&path).map_err(|_| QuickWriteError::InvalidBody(format!("正文文件缺失: {}", path.display())))?;
        let envelope: QuickNoteEnvelope = serde_json::from_slice(&bytes).map_err(|error| QuickWriteError::InvalidBody(error.to_string()))?;
        envelope.validate().map_err(QuickWriteError::InvalidBody)?;
        let encoded = encode_envelope(&envelope)?;
        let hash = hash_hex(encoded.as_bytes());
        let preview = preview_text(&envelope.text, envelope.images.len());
        let image_count = envelope.images.len() as i64;
        let now = now_iso();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO quick_notes(id,created_at,updated_at,preview_text,image_count,content_hash,is_dirty,is_conflict,cloud_deleted,restore_pending_at) VALUES(?1,?2,?3,?4,?5,?6,1,0,0,?3)",
            params![id, created, now, preview, image_count, hash],
        )?;
        replace_assets(&tx, id, &envelope.images)?;
        tx.execute("DELETE FROM quick_note_deleted WHERE id=?1", [id])?;
        let relations: i64 = tx.query_row(
            "SELECT COUNT(*) FROM tag_links WHERE target_kind=?1 AND target_id=?2",
            params![TARGET_KIND_QUICK_NOTE, id],
            |row| row.get(0),
        )?;
        if relations > 0 {
            upsert_link_version(&tx, TARGET_KIND_QUICK_NOTE, id, &now)?;
            bump_tags_pending(&tx);
        }
        tx.commit()?;
        receipt_of(&conn, id)
    }

    /// Permanent delete: keep the tombstone with purged_at, drop tag links and files.
    pub fn purge_quick_note(&self, id: &str) -> QuickWriteResult<()> {
        if !is_safe_path_segment(id) {
            return Err(QuickWriteError::InvalidId(id.to_string()));
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let changed = tx.execute(
            "UPDATE quick_note_deleted SET purged_at=?2,ready_to_sync=1,cloud_deleted=0,updated_at=?2 WHERE id=?1",
            params![id, now_iso()],
        )?;
        if changed == 0 {
            return Err(QuickWriteError::NotFound(id.to_string()));
        }
        tx.execute(
            "DELETE FROM tag_links WHERE target_kind=?1 AND target_id=?2",
            params![TARGET_KIND_QUICK_NOTE, id],
        )?;
        tx.execute(
            "DELETE FROM tag_link_versions WHERE target_kind=?1 AND target_id=?2",
            params![TARGET_KIND_QUICK_NOTE, id],
        )?;
        tx.commit()?;
        let _ = fs::remove_file(self.body_path(id)?);
        let _ = fs::remove_dir_all(self.assets_dir().join(id));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quick_store::{QuickNoteSyncState, QuickStore};
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::TempDir;

    // Valid envelope (asset hash must be 64 lowercase hex; the read-only fixture's "h1" is not,
    // so update/restore validation would reject it).
    const Q1_BODY: &str = r#"{"version":3,"text":"hello","body":"<p>hello</p>","images":[{"id":"img-1","filename":"a.png","mimeType":"image/png","width":10,"height":10,"size":123,"hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}"#;
    const TAG_WORK_NAME: &str = "工作";
    const TAG_IDEA_NAME: &str = "灵感";

    /// Schema copied from quick_store.rs tests (desktop DDL) plus the columns added by
    /// electron/quickNotes/schema.ts migrations (restore_pending_at, unique asset filename).
    const SCHEMA: &str = r#"
        CREATE TABLE quick_notes (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          preview_text TEXT NOT NULL,
          image_count INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          is_conflict INTEGER NOT NULL DEFAULT 0,
          cloud_deleted INTEGER NOT NULL DEFAULT 0,
          restore_pending_at TEXT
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
        CREATE UNIQUE INDEX idx_quick_note_assets_file ON quick_note_assets(quick_note_id, filename);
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
        CREATE TABLE quick_note_conversions (
          source_quick_note_id TEXT PRIMARY KEY,
          target_note_id TEXT NOT NULL,
          target_notebook_id TEXT NOT NULL,
          state TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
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
          ('q1','2026-01-01T00:00:00.000Z','2026-01-05T00:00:00.000Z','第一条小记',2,'hash-q1',1,0,0,NULL),
          ('q2','2026-01-02T00:00:00.000Z','2026-01-06T00:00:00.000Z','第二条小记',1,'hash-q2',0,1,0,NULL);
        INSERT INTO quick_note_assets VALUES
          ('a1','q1','a.png','image/png',10,10,123,'ah1'),
          ('a2','q1','b.pdf','application/pdf',NULL,NULL,456,'ah2'),
          ('a3','q2','c.jpg','image/jpeg',5,5,789,'ah3');
        INSERT INTO quick_note_deleted VALUES
          ('q-deleted','2026-01-03T00:00:00.000Z','2026-01-03T00:00:00.000Z','2026-01-04T00:00:00.000Z',NULL,1,NULL,0);
        INSERT INTO device_state VALUES ('quick_tombstones_published_at','0');
    "#;

    /// Fixture with real derived tag ids (t_ + sha256 prefix), like a production database.
    struct Fixture {
        _temp: TempDir,
        root: PathBuf,
        store: QuickWriteStore,
        work: String,
        idea: String,
    }

    fn fixture() -> Fixture {
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace-default");
        let quick_root = workspace.join(QUICK_NOTES_DIR);
        fs::create_dir_all(quick_root.join("items")).unwrap();
        fs::create_dir_all(quick_root.join("assets")).unwrap();
        let work = tag_id_for_name(TAG_WORK_NAME);
        let idea = tag_id_for_name(TAG_IDEA_NAME);
        {
            let conn = Connection::open(quick_root.join("metadata.sqlite3")).unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            conn.execute(
                "INSERT INTO tags(id,name,sort_order,created_at,updated_at) VALUES \
                 (?1,?2,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'), \
                 (?3,?4,1,'2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z')",
                params![work, TAG_WORK_NAME, idea, TAG_IDEA_NAME],
            )
            .unwrap();
            for (kind, target, tag, position) in [
                ("quickNote", "q1", &work, 0),
                ("quickNote", "q1", &idea, 1),
                ("quickNote", "q2", &idea, 0),
                ("note", "n1", &work, 0),
            ] {
                conn.execute(
                    "INSERT INTO tag_links(target_kind,target_id,tag_id,position) VALUES(?1,?2,?3,?4)",
                    params![kind, target, tag, position],
                )
                .unwrap();
            }
        }
        fs::write(quick_root.join("items/q1.qnote"), Q1_BODY).unwrap();
        let store = QuickWriteStore::open_quick_notes_root(&quick_root).unwrap();
        Fixture {
            _temp: temp,
            root: quick_root,
            store,
            work,
            idea,
        }
    }

    fn open_db(root: &Path) -> Connection {
        Connection::open(root.join("metadata.sqlite3")).unwrap()
    }

    fn read_json(root: &Path, id: &str) -> serde_json::Value {
        let path = root.join("items").join(format!("{id}.qnote"));
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    fn image(id: &str, filename: &str, mime: &str) -> QuickNoteImageMeta {
        QuickNoteImageMeta {
            id: id.to_string(),
            filename: filename.to_string(),
            mime_type: mime.to_string(),
            width: Some(10),
            height: Some(10),
            size: 123,
            hash: "a".repeat(64),
        }
    }

    #[test]
    fn creates_envelope_row_and_tag_links() {
        let fixture = fixture();
        let tag_ids = vec![fixture.idea.clone()];
        let receipt = fixture
            .store
            .create_quick_note(&CreateQuickNote {
                id: "q-new",
                text: "hello   world",
                body: None,
                images: &[],
                tag_ids: &tag_ids,
            })
            .unwrap();

        assert_eq!(receipt.id, "q-new");
        assert_eq!(receipt.preview_text, "hello world");
        assert_eq!(receipt.image_count, 0);
        assert_eq!(receipt.tag_ids, tag_ids);
        assert!(!receipt.tags_updated_at.is_empty());
        assert_eq!(receipt.created_at, receipt.updated_at);

        let bytes = fs::read(fixture.root.join("items/q-new.qnote")).unwrap();
        assert_eq!(receipt.content_hash, hash_hex(&bytes));
        assert!(bytes.ends_with(b"\n"));
        let envelope: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(envelope["version"], 3);
        assert_eq!(envelope["text"], "hello   world");
        assert_eq!(envelope["images"], json!([]));
        assert!(envelope["body"]
            .as_str()
            .unwrap()
            .contains("hello   world"));

        // Read/List through the read-only store (same DB, WAL: no lock conflict).
        let reader = QuickStore::open_quick_notes_root(&fixture.root).unwrap();
        let document = reader.read_quick_note("q-new").unwrap();
        assert!(!document.body_missing);
        assert_eq!(document.tag_ids, tag_ids);
        assert_eq!(document.tags, vec![TAG_IDEA_NAME]);
        let list = reader.list_quick_notes(None, None).unwrap();
        let summary = list.iter().find(|summary| summary.id == "q-new").unwrap();
        assert_eq!(summary.sync_state, QuickNoteSyncState::Local);
        assert_eq!(summary.tag_ids, tag_ids);
        assert_eq!(summary.preview_text, "hello world");
    }

    #[test]
    fn create_keeps_only_images_referenced_by_body() {
        let fixture = fixture();
        let body = r#"<p id="p1" class="ne-p"><card type="inline" name="image" value="a.png"></card></p>"#;
        let receipt = fixture
            .store
            .create_quick_note(&CreateQuickNote {
                id: "q-img",
                text: "图",
                body: Some(body),
                images: &[
                    image("img-1", "a.png", "image/png"),
                    image("img-2", "b.png", "image/png"),
                ],
                tag_ids: &[],
            })
            .unwrap();
        assert_eq!(receipt.image_count, 1);
        assert_eq!(receipt.tags_updated_at, "");
        let envelope = read_json(&fixture.root, "q-img");
        assert_eq!(envelope["images"][0]["mimeType"], "image/png");
        assert_eq!(envelope["images"][0]["width"], 10);
        assert_eq!(envelope["images"].as_array().unwrap().len(), 1);

        let reader = QuickStore::open_quick_notes_root(&fixture.root).unwrap();
        let summary = reader
            .list_quick_notes(None, None)
            .unwrap()
            .into_iter()
            .find(|summary| summary.id == "q-img")
            .unwrap();
        assert_eq!(summary.asset_mime_types, vec!["image/png"]);
    }

    #[test]
    fn create_validates_id_duplicate_and_content() {
        let fixture = fixture();
        assert!(matches!(
            fixture.store.create_quick_note(&CreateQuickNote {
                id: "../escape",
                text: "x",
                body: None,
                images: &[],
                tag_ids: &[],
            }),
            Err(QuickWriteError::InvalidId(_))
        ));
        assert!(matches!(
            fixture.store.create_quick_note(&CreateQuickNote {
                id: "q1",
                text: "x",
                body: None,
                images: &[],
                tag_ids: &[],
            }),
            Err(QuickWriteError::AlreadyExists(_))
        ));
        // A rejected create leaves neither the body file nor its staging file behind.
        assert!(!fixture.root.join("items/.q1.qnote.tmp").exists());
        assert!(matches!(
            fixture.store.create_quick_note(&CreateQuickNote {
                id: "q-empty",
                text: "   ",
                body: None,
                images: &[],
                tag_ids: &[],
            }),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture.store.create_quick_note(&CreateQuickNote {
                id: "q-badtag",
                text: "x",
                body: None,
                images: &[],
                tag_ids: &["bad-id".to_string()],
            }),
            Err(QuickWriteError::InvalidInput(_))
        ));
        // Well-formed but unknown tag id: rejected by the directory check.
        assert!(matches!(
            fixture.store.create_quick_note(&CreateQuickNote {
                id: "q-unknown-tag",
                text: "x",
                body: None,
                images: &[],
                tag_ids: &["t_0000000000000000".to_string()],
            }),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(!fixture.root.join("items/q-unknown-tag.qnote").exists());
        assert!(!fixture.root.join("items/.q-unknown-tag.qnote.tmp").exists());

        // preview truncates at 120 scalars.
        let long_text = "a".repeat(130);
        let receipt = fixture
            .store
            .create_quick_note(&CreateQuickNote {
                id: "q-long",
                text: &long_text,
                body: None,
                images: &[],
                tag_ids: &[],
            })
            .unwrap();
        assert_eq!(receipt.preview_text.chars().count(), 120);
    }

    #[test]
    fn updates_body_row_and_replaces_tags() {
        let fixture = fixture();
        let before_updated: String = open_db(&fixture.root)
            .query_row("SELECT updated_at FROM quick_notes WHERE id='q1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let tag_ids = vec![fixture.idea.clone()];
        let receipt = fixture
            .store
            .update_quick_note(
                "q1",
                &UpdateQuickNote {
                    text: "next",
                    body: Some("<p id=\"p\">next</p>"),
                    images: &[],
                    tag_ids: Some(&tag_ids),
                },
            )
            .unwrap();
        assert_eq!(receipt.preview_text, "next");
        assert_ne!(receipt.content_hash, "hash-q1");
        assert!(receipt.updated_at > before_updated);
        assert_eq!(receipt.tag_ids, tag_ids);

        let bytes = fs::read(fixture.root.join("items/q1.qnote")).unwrap();
        assert_eq!(receipt.content_hash, hash_hex(&bytes));
        let envelope = read_json(&fixture.root, "q1");
        assert_eq!(envelope["text"], "next");
        assert_eq!(envelope["body"], "<p id=\"p\">next</p>");

        // Identical content keeps updated_at (sameQuickNoteContent rule); None keeps links.
        let same = fixture
            .store
            .update_quick_note(
                "q1",
                &UpdateQuickNote {
                    text: "next",
                    body: Some("<p id=\"p\">next</p>"),
                    images: &[],
                    tag_ids: None,
                },
            )
            .unwrap();
        assert_eq!(same.updated_at, receipt.updated_at);
        assert_eq!(same.tag_ids, tag_ids);
        assert_eq!(same.tags_updated_at, receipt.tags_updated_at);
    }

    #[test]
    fn update_requires_row_and_body() {
        let fixture = fixture();
        assert!(matches!(
            fixture.store.update_quick_note(
                "missing",
                &UpdateQuickNote {
                    text: "x",
                    body: None,
                    images: &[],
                    tag_ids: None,
                },
            ),
            Err(QuickWriteError::NotFound(_))
        ));
        // q2 has a row but no body file: the dedicated missing-body path owns that case.
        assert!(matches!(
            fixture.store.update_quick_note(
                "q2",
                &UpdateQuickNote {
                    text: "x",
                    body: None,
                    images: &[],
                    tag_ids: None,
                },
            ),
            Err(QuickWriteError::NotFound(_))
        ));
        // Corrupted persisted body: refuse to build a new row on top of it.
        fs::write(fixture.root.join("items/q1.qnote"), "not json").unwrap();
        assert!(matches!(
            fixture.store.update_quick_note(
                "q1",
                &UpdateQuickNote {
                    text: "x",
                    body: None,
                    images: &[],
                    tag_ids: None,
                },
            ),
            Err(QuickWriteError::InvalidBody(_))
        ));
    }

    #[test]
    fn sets_quick_note_tags_and_bumps_version() {
        let fixture = fixture();
        let receipt = fixture
            .store
            .set_quick_note_tags("q1", std::slice::from_ref(&fixture.idea))
            .unwrap();
        assert_eq!(receipt.target_kind, "quickNote");
        assert_eq!(receipt.tag_ids, vec![fixture.idea.clone()]);
        assert!(!receipt.tags_updated_at.is_empty());

        let db = open_db(&fixture.root);
        let ids: Vec<String> = {
            let mut stmt = db
                .prepare("SELECT tag_id FROM tag_links WHERE target_kind='quickNote' AND target_id='q1' ORDER BY position")
                .unwrap();
            let rows = stmt.query_map([], |row| row.get(0)).unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(ids, vec![fixture.idea.clone()]);

        assert!(matches!(
            fixture
                .store
                .set_quick_note_tags("q1", &["t_0000000000000000".to_string()]),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture.store.set_quick_note_tags("q1", &["bad".to_string()]),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture
                .store
                .set_quick_note_tags("missing", std::slice::from_ref(&fixture.work)),
            Err(QuickWriteError::NotFound(_))
        ));
    }

    #[test]
    fn sets_document_tags_without_quick_note_row() {
        let fixture = fixture();
        let receipt = fixture
            .store
            .set_note_tags(
                "doc-without-row",
                &[fixture.work.clone(), fixture.idea.clone()],
            )
            .unwrap();
        assert_eq!(receipt.target_kind, "note");
        assert_eq!(receipt.target_id, "doc-without-row");

        let reader = QuickStore::open_quick_notes_root(&fixture.root).unwrap();
        let links = reader.list_note_tag_links().unwrap();
        assert!(links
            .iter()
            .any(|link| link.target_id == "doc-without-row" && link.tag_id == fixture.idea));

        // n1 already had the work tag in the fixture; an empty set clears it.
        fixture.store.set_note_tags("n1", &[]).unwrap();
        let links = reader.list_note_tag_links().unwrap();
        assert!(!links.iter().any(|link| link.target_id == "n1"));

        assert!(matches!(
            fixture.store.set_note_tags("", &[]),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture
                .store
                .set_note_tags("n1", &["t_0000000000000000".to_string()]),
            Err(QuickWriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn create_tag_derives_stable_id_and_is_idempotent() {
        let fixture = fixture();
        let first = fixture.store.create_tag("  新标签  ").unwrap();
        assert_eq!(first.name, "新标签");
        assert_eq!(first.id, tag_id_for_name("新标签"));
        assert_ne!(first.id, fixture.work);
        assert_eq!(first.id.len(), 18);
        assert_eq!(first.created_at, first.updated_at);

        let again = fixture.store.create_tag("新标签").unwrap();
        assert_eq!(again.id, first.id);
        assert_eq!(again.created_at, first.created_at);

        let db = open_db(&fixture.root);
        let order: i64 = db
            .query_row("SELECT sort_order FROM tags WHERE id=?1", [&first.id], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(order, 2); // fixture already has two tags at 0 and 1
        let count: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tags WHERE name='新标签'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);

        assert!(matches!(
            fixture.store.create_tag("   "),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture.store.create_tag(UNTAGGED_FILTER_LABEL),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture.store.create_tag(&"x".repeat(33)),
            Err(QuickWriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn update_tag_renames_and_rejects_duplicates() {
        let fixture = fixture();
        let renamed = fixture.store.update_tag(&fixture.work, "工作2").unwrap();
        assert_eq!(renamed.name, "工作2");
        assert_eq!(renamed.created_at, "2026-01-01T00:00:00.000Z");
        assert!(renamed.updated_at > renamed.created_at);

        let db = open_db(&fixture.root);
        let name: String = db
            .query_row("SELECT name FROM tags WHERE id=?1", [&fixture.work], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(name, "工作2");

        assert!(matches!(
            fixture.store.update_tag(&fixture.work, TAG_IDEA_NAME),
            Err(QuickWriteError::InvalidInput(_))
        ));
        assert!(matches!(
            fixture.store.update_tag("missing", "x"),
            Err(QuickWriteError::NotFound(_))
        ));
        // Same name is a no-op rename (allowed).
        assert_eq!(
            fixture.store.update_tag(&fixture.idea, TAG_IDEA_NAME).unwrap().name,
            TAG_IDEA_NAME
        );
    }

    #[test]
    fn delete_tag_clears_links_versions_and_records_pending() {
        let fixture = fixture();
        // Record relation versions for both target kinds first.
        fixture
            .store
            .set_quick_note_tags("q1", std::slice::from_ref(&fixture.work))
            .unwrap();
        fixture
            .store
            .set_note_tags("n1", std::slice::from_ref(&fixture.work))
            .unwrap();

        let outcome = fixture.store.delete_tag(&fixture.work).unwrap();
        assert_eq!(outcome.id, fixture.work);
        assert_eq!(outcome.removed_links, 2); // quickNote q1 + note n1
        assert_eq!(outcome.pending_deletes, vec![fixture.work.clone()]);

        let db = open_db(&fixture.root);
        let tags: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tags WHERE id=?1",
                [&fixture.work],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tags, 0);
        let links: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tag_links WHERE tag_id=?1",
                [&fixture.work],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(links, 0);
        let versions: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tag_link_versions WHERE (target_kind='quickNote' AND target_id='q1') OR (target_kind='note' AND target_id='n1')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(versions, 0);
        let pending: String = db
            .query_row(
                "SELECT value FROM device_state WHERE key='tag_deleted'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending, format!("[\"{}\"]", fixture.work));
        let pending_count: String = db
            .query_row(
                "SELECT value FROM device_state WHERE key='tags_pending'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending_count, "2"); // set_quick_note_tags changed the set; delete_tag bumped

        assert!(matches!(
            fixture.store.delete_tag(&fixture.work),
            Err(QuickWriteError::NotFound(_))
        ));

        // Re-creating the same name derives the same id and revokes the delete intent.
        let recreated = fixture.store.create_tag(TAG_WORK_NAME).unwrap();
        assert_eq!(recreated.id, fixture.work);
        let pending_rows: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM device_state WHERE key='tag_deleted'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending_rows, 0);
    }



    #[test]
    fn reorders_and_merges_tags() {
        let fixture = fixture();
        let tags = fixture.store.reorder_tags(&[fixture.idea.clone(), fixture.work.clone()]).unwrap();
        assert_eq!(tags.first().map(|tag| tag.id.as_str()), Some(fixture.idea.as_str()));
        let (updated, failed) = fixture.store.merge_tags(&fixture.idea, &fixture.work).unwrap();
        assert!(updated >= 1);
        assert_eq!(failed, 0);
        let names: Vec<String> = {
            let db = open_db(&fixture.root);
            let mut stmt = db.prepare("SELECT name FROM tags").unwrap();
            let rows = stmt.query_map([], |row| row.get(0)).unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert!(!names.contains(&TAG_IDEA_NAME.to_string()));
    }

    #[test]
    fn delete_restore_purge_round_trip() {
        let fixture = fixture();
        fixture.store.delete_quick_note("q1").unwrap();
        let db = open_db(&fixture.root);
        assert_eq!(db.query_row("SELECT COUNT(*) FROM quick_notes WHERE id='q1'", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert!(fixture.root.join("items/q1.qnote").exists());
        let receipt = fixture.store.restore_quick_note("q1").unwrap();
        assert_eq!(receipt.id, "q1");
        assert!(fixture.root.join("items/q1.qnote").exists());
        fixture.store.delete_quick_note("q1").unwrap();
        fixture.store.purge_quick_note("q1").unwrap();
        assert!(!fixture.root.join("items/q1.qnote").exists());
        let purged: i64 = open_db(&fixture.root)
            .query_row("SELECT COUNT(*) FROM quick_note_deleted WHERE id='q1' AND purged_at IS NOT NULL", [], |row| row.get(0))
            .unwrap();
        assert_eq!(purged, 1);
    }

    #[test]
    fn missing_database_is_an_error() {
        let temp = TempDir::new().unwrap();
        assert!(matches!(
            QuickWriteStore::open(temp.path()),
            Err(QuickWriteError::DatabaseMissing(_))
        ));
    }
    #[test]
    fn quick_conversion_records_target_in_quick_db() {
        let f = fixture();
        f.store.delete_quick_note("q1").unwrap();
        f.store.record_quick_conversion("q1", "n-new", "nb-1").unwrap();
        let conn = open_db(&f.root);
        let target: String = conn.query_row("SELECT conversion_target_note_id FROM quick_note_deleted WHERE id='q1'", [], |row| row.get(0)).unwrap();
        assert_eq!(target, "n-new");
        let state: String = conn.query_row("SELECT state FROM quick_note_conversions WHERE source_quick_note_id='q1'", [], |row| row.get(0)).unwrap();
        assert_eq!(state, "complete");
    }

}
