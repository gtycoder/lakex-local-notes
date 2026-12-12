//! Read-only desktop full-text search store.
//!
//! This is the Rust side of the existing desktop search stack: it opens
//! <data-root>/workspace-default/metadata.sqlite3 and reads the **existing**
//! notes_fts (FTS5 / unicode61) + search_index ledger written by the Electron
//! application. Nothing here writes, rebuilds or migrates an index.
//!
//! ## Index / query contract (must stay identical to TypeScript)
//!
//! Both sides use src/core/search/segment.ts:
//! - CJK runes (Han, Kana, Hangul, extension blocks) become **one token each**;
//! - Latin / digit runs stay whole words;
//! - everything else is a separator.
//!
//! The FTS tokenizer is unicode61 (src/core/search/schema.ts), so the indexed
//! text contains spaces between Chinese characters and a Chinese query of any
//! length can be resolved through the index. A query term is turned into a
//! quoted FTS5 phrase so its tokens must be adjacent (this is what makes
//! "编辑器" differ from "编辑 ... 器"). A single Latin/digit token with two or
//! more characters becomes a prefix query ("Lak" -> "Lake"); FTS5 reserved
//! words (AND/OR/NOT/NEAR) are quoted literally.
//!
//! Snippets are generated from the raw plain text (notes.text_cache) by this
//! module, not by FTS5 snippet()/highlight(): the indexed text is
//! pre-segmented, and the renderer expects the same HTML (<mark>) from both
//! engines (src/core/search/snippet.ts).
//!
//! ## Read-only + WAL
//!
//! The connection first tries SQLITE_OPEN_READ_ONLY. WAL databases need a
//! writable -shm file, so when the read-only open fails we fall back to
//! SQLITE_OPEN_READ_WRITE and immediately pin the connection with
//! PRAGMA query_only=1 (same policy as mobile_store.rs / quick_store.rs).
//! The public surface only ever issues SELECTs.
//!
//! ## FTS fallback (verified schema)
//!
//! electron/schemaInit.ts creates notes_fts and search_index unconditionally
//! and notes.text_cache is part of the base schema, so a database that has
//! been opened by the desktop app always has the FTS path. The store still
//! detects availability at open time and falls back to a LIKE scan when:
//! - notes_fts or search_index is missing (old/hand-built DB, fixture), or
//! - SELECT ... FROM notes_fts cannot even be prepared (SQLite build without
//!   the FTS5 module).
//!
//! The fallback is intentionally degraded: it matches the escaped raw query
//! against tree_nodes.title and notes.text_cache and therefore cannot see a
//! body whose plain-text cache is NULL. It exists for diagnosing/opening
//! incomplete databases, not as the normal path. A stale FTS index (writes
//! made by a backend that does not index) is **not** detected by this module:
//! rebuilding remains the indexer's job.
//!
//! Integration: register in lib.rs (mod search_store; pub use
//! search_store::*;) and expose SearchStore::search through the Tauri
//! adapter. No Tauri/UI dependency lives in this file.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;

use crate::paths::{database_path, workspace_root, TRASH_NOTEBOOK_ID};

/// Default result count, matching clampSearchLimit in src/core/ipcLimits.ts.
pub const DEFAULT_SEARCH_LIMIT: usize = 30;
/// Hard cap, matching MAX_SEARCH_RESULTS in src/core/ipcLimits.ts.
pub const MAX_SEARCH_LIMIT: usize = 200;

const NOTES_FTS_TABLE: &str = "notes_fts";
const SEARCH_LEDGER_TABLE: &str = "search_index";

/// Errors from opening/reading the search database.
#[derive(Debug, thiserror::Error)]
pub enum SearchStoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("workspace database missing: {0}")]
    DatabaseMissing(String),
    #[error("search database mutex poisoned")]
    MutexPoisoned,
}

type Result<T> = std::result::Result<T, SearchStoreError>;

/// Whether the hit came from the title or the body (NoteSearchHit.matchType).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMatchType {
    Title,
    Body,
}

/// One search hit, shaped like NoteSearchHit in src/lib/native.ts.
///
/// kind is always "note" here; quick notes have their own database/FTS index
/// and are merged by the IPC layer. parent_title is None for a document whose
/// parent node is missing.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSearchHit {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub snippet: String,
    pub match_type: SearchMatchType,
    pub updated_at: String,
    pub parent_title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchMode {
    Fts,
    Like,
}

/// Read-only handle over the desktop workspace database.
#[derive(Debug)]
pub struct SearchStore {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    mode: SearchMode,
}

impl SearchStore {
    /// Open from the desktop data root (e.g. default_data_root()):
    /// <data_root>/workspace-default/metadata.sqlite3.
    pub fn open(data_root: &Path) -> Result<Self> {
        Self::open_workspace(&workspace_root(data_root))
    }

    /// Open from an explicit workspace root:
    /// <workspace_root>/metadata.sqlite3.
    pub fn open_workspace(workspace_root: &Path) -> Result<Self> {
        Self::open_database(&database_path(workspace_root))
    }

    /// Open an explicit database file (tests, backups, future layouts).
    pub fn open_database(db_path: &Path) -> Result<Self> {
        if !db_path.exists() {
            return Err(SearchStoreError::DatabaseMissing(db_path.display().to_string()));
        }
        let conn = open_read_only(db_path)?;
        let mode = detect_mode(&conn)?;
        Ok(Self { db_path: db_path.to_path_buf(), conn: Mutex::new(conn), mode })
    }

    /// The .../workspace-default/metadata.sqlite3 file this store is reading.
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// true when the FTS5 index is usable (diagnostics/tests); false means the
    /// degraded LIKE path is active.
    pub fn fts_enabled(&self) -> bool {
        self.mode == SearchMode::Fts
    }

    /// Search active documents (trash subtree excluded).
    ///
    /// limit: None/0 -> 30, values above 200 are capped, matching
    /// clampSearchLimit. An empty/whitespace-only query returns no rows.
    pub fn search(&self, query: &str, limit: Option<usize>) -> Result<Vec<NoteSearchHit>> {
        let normalized = query.trim();
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        let limit = normalize_limit(limit);
        let conn = self.conn.lock().map_err(|_| SearchStoreError::MutexPoisoned)?;
        match self.mode {
            SearchMode::Fts => search_fts(&conn, normalized, limit),
            SearchMode::Like => search_like(&conn, normalized, limit),
        }
    }
}

fn normalize_limit(limit: Option<usize>) -> usize {
    match limit {
        Some(value) if value > 0 => value.min(MAX_SEARCH_LIMIT),
        _ => DEFAULT_SEARCH_LIMIT,
    }
}

/// Read-only connection with the WAL-safe query_only fallback described in
/// the module docs.
fn open_read_only(path: &Path) -> Result<Connection> {
    let readonly = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    let conn = match Connection::open_with_flags(path, readonly) {
        Ok(conn) => conn,
        // Hot WAL needs a writable -shm; pin the connection immediately instead.
        Err(_) => Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI,
        )?,
    };
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "query_only", true)?;
    Ok(conn)
}

fn detect_mode(conn: &Connection) -> Result<SearchMode> {
    if !table_exists(conn, NOTES_FTS_TABLE)? || !table_exists(conn, SEARCH_LEDGER_TABLE)? {
        return Ok(SearchMode::Like);
    }
    // Preparing forces SQLite to resolve the FTS5 module. A DB copied from a
    // build without FTS5 has the table/shadow tables but cannot MATCH.
    match conn.prepare("SELECT rowid FROM notes_fts LIMIT 1") {
        Ok(_) => Ok(SearchMode::Fts),
        Err(_) => Ok(SearchMode::Like),
    }
}

fn table_exists(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE name=?1 AND type='table'",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Row projection shared by both query paths.
struct SearchRow {
    id: String,
    title: String,
    body_plain: Option<String>,
    updated_at: String,
    parent_title: Option<String>,
    /// 0 = exact title, 1 = title prefix, 2 = title substring, >=3 = body.
    title_match: i64,
}

impl SearchRow {
    fn into_hit(self, query: &str) -> NoteSearchHit {
        let from_title = self.title_match < 3;
        let title_snippet = if from_title { build_snippet(&self.title, query) } else { String::new() };
        let body_snippet = build_snippet(self.body_plain.as_deref().unwrap_or(""), query);
        let snippet = if from_title {
            if title_snippet.is_empty() { body_snippet } else { title_snippet }
        } else if body_snippet.is_empty() {
            title_snippet
        } else {
            body_snippet
        };
        NoteSearchHit {
            id: self.id,
            kind: "note".to_string(),
            title: self.title,
            snippet,
            match_type: if from_title { SearchMatchType::Title } else { SearchMatchType::Body },
            updated_at: self.updated_at,
            parent_title: self.parent_title,
        }
    }
}

/// Same trash-subtree rule as electron/sql/treeFragments.ts: anchor is the
/// trash notebook, recursion follows parent_id, UNION makes cycles converge.
/// Placeholders: [trashId, trashId] first.
const FTS_SEARCH_SQL: &str = r#"
WITH RECURSIVE trash_ids(id) AS (
  SELECT ? FROM tree_nodes WHERE id=?
  UNION SELECT t.id FROM tree_nodes t JOIN trash_ids ti ON t.parent_id=ti.id
)
SELECT si.note_id AS note_id, t.title AS title, n.text_cache AS body_plain,
       t.updated_at AS updated_at, parent.title AS parent_title,
       CASE WHEN t.title = ? THEN 0
            WHEN t.title LIKE ? ESCAPE '\' THEN 1
            WHEN t.title LIKE ? ESCAPE '\' THEN 2
            ELSE 3 END AS title_match
FROM notes_fts
JOIN search_index si ON si.fts_rowid = notes_fts.rowid
JOIN tree_nodes t ON t.note_file_id = si.note_id
LEFT JOIN tree_nodes parent ON parent.id = t.parent_id
LEFT JOIN notes n ON n.id = si.note_id
WHERE notes_fts MATCH ? AND t.node_type = 'note' AND t.deleted_at IS NULL
  AND t.id NOT IN (SELECT id FROM trash_ids)
ORDER BY title_match, bm25(notes_fts, 10.0, 1.0), t.updated_at DESC
LIMIT ?
"#;

/// Degraded path used only when the FTS tables/module are unavailable.
/// It matches the escaped raw query against title / plain-text cache; title
/// matches are still ranked before body matches.
const LIKE_SEARCH_SQL: &str = r#"
WITH RECURSIVE trash_ids(id) AS (
  SELECT ? FROM tree_nodes WHERE id=?
  UNION SELECT t.id FROM tree_nodes t JOIN trash_ids ti ON t.parent_id=ti.id
)
SELECT t.note_file_id AS note_id, t.title AS title, n.text_cache AS body_plain,
       t.updated_at AS updated_at, parent.title AS parent_title,
       CASE WHEN t.title = ? THEN 0
            WHEN t.title LIKE ? ESCAPE '\' THEN 1
            WHEN t.title LIKE ? ESCAPE '\' THEN 2
            ELSE 3 END AS title_match
FROM tree_nodes t
JOIN notes n ON n.id = t.note_file_id
LEFT JOIN tree_nodes parent ON parent.id = t.parent_id
WHERE t.node_type = 'note' AND t.deleted_at IS NULL
  AND t.id NOT IN (SELECT id FROM trash_ids)
  AND (t.title LIKE ? ESCAPE '\' OR IFNULL(n.text_cache, '') LIKE ? ESCAPE '\')
ORDER BY title_match, t.updated_at DESC
LIMIT ?
"#;

fn search_fts(conn: &Connection, query: &str, limit: usize) -> Result<Vec<NoteSearchHit>> {
    let Some(match_expression) = build_match_expression(query) else {
        return Ok(Vec::new());
    };
    let escaped = escape_like(query);
    let prefix = format!("{escaped}%");
    let contains = format!("%{escaped}%");
    let mut stmt = conn.prepare(FTS_SEARCH_SQL)?;
    let rows = stmt.query_map(
        params![
            TRASH_NOTEBOOK_ID,
            TRASH_NOTEBOOK_ID,
            query,
            prefix,
            contains,
            match_expression,
            limit as i64
        ],
        |row| {
            Ok(SearchRow {
                id: row.get(0)?,
                title: row.get(1)?,
                body_plain: row.get(2)?,
                updated_at: row.get(3)?,
                parent_title: row.get(4)?,
                title_match: row.get(5)?,
            })
        },
    )?;
    let rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().map(|row| row.into_hit(query)).collect())
}

fn search_like(conn: &Connection, query: &str, limit: usize) -> Result<Vec<NoteSearchHit>> {
    let escaped = escape_like(query);
    let prefix = format!("{escaped}%");
    let contains = format!("%{escaped}%");
    let mut stmt = conn.prepare(LIKE_SEARCH_SQL)?;
    let rows = stmt.query_map(
        params![
            TRASH_NOTEBOOK_ID,
            TRASH_NOTEBOOK_ID,
            query,
            prefix,
            contains,
            contains,
            contains,
            limit as i64
        ],
        |row| {
            Ok(SearchRow {
                id: row.get(0)?,
                title: row.get(1)?,
                body_plain: row.get(2)?,
                updated_at: row.get(3)?,
                parent_title: row.get(4)?,
                title_match: row.get(5)?,
            })
        },
    )?;
    let rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().map(|row| row.into_hit(query)).collect())
}

// ---------------------------------------------------------------------------
// Segmentation / FTS query construction (TypeScript parity)
// ---------------------------------------------------------------------------

/// One CJK rune = one token. Ranges copied from src/core/search/segment.ts.
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3040..=0x30FF
            | 0xAC00..=0xD7AF
            | 0x20000..=0x2FA1F
    )
}

/// segmentText: CJK per char, Unicode letters/numbers as whole words,
/// everything else is a separator.
fn segment_text(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buffer = String::new();
    for ch in text.chars() {
        if is_cjk_char(ch) {
            flush_buffer(&mut buffer, &mut out);
            out.push(ch.to_string());
        } else if ch.is_alphanumeric() {
            buffer.push(ch);
        } else {
            flush_buffer(&mut buffer, &mut out);
        }
    }
    flush_buffer(&mut buffer, &mut out);
    out
}

fn flush_buffer(buffer: &mut String, out: &mut Vec<String>) {
    if !buffer.is_empty() {
        out.push(std::mem::take(buffer));
    }
}

/// Index text contract used by the write side / tests: tokens joined by spaces.
/// The Electron indexer stores exactly this in notes_fts.title/body.
pub fn segment_to_index_text(text: &str) -> String {
    segment_text(text).join(" ")
}

const FTS5_RESERVED_WORDS: [&str; 4] = ["and", "or", "not", "near"];

/// buildMatchExpression: whitespace terms -> quoted adjacent-token phrases;
/// single Latin/digit token >= 2 chars -> prefix query; reserved words stay
/// quoted literals.
fn build_match_expression(query: &str) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for term in query.split_whitespace() {
        let tokens = segment_text(term);
        if tokens.is_empty() {
            continue;
        }
        if tokens.len() == 1
            && tokens[0].chars().count() >= 2
            && !tokens[0].chars().next().is_some_and(is_cjk_char)
        {
            let token = &tokens[0];
            if FTS5_RESERVED_WORDS.iter().any(|word| word.eq_ignore_ascii_case(token)) {
                parts.push(format!("\"{}\"", token.replace('"', "\"\"")));
            } else {
                parts.push(format!("{token}*"));
            }
            continue;
        }
        let inner = tokens.join(" ").replace('"', "\"\"");
        parts.push(format!("\"{inner}\""));
    }
    if parts.is_empty() { None } else { Some(parts.join(" ")) }
}

/// escapeLike: escape backslash, percent and underscore for LIKE ... ESCAPE.
fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Snippet (TypeScript parity, safe HTML)
// ---------------------------------------------------------------------------

const SNIPPET_BEFORE: usize = 60;
const SNIPPET_AFTER: usize = 120;

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn chars_to_string(chars: &[char]) -> String {
    chars.iter().copied().collect()
}

fn find_subsequence(haystack: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// buildSnippet: earliest hit wins, +/- window, all terms highlighted with
/// <mark>, overlapping/adjacent ranges merged, output HTML-escaped.
///
/// Offsets here are Unicode scalar values; for BMP text (including Chinese)
/// this is identical to the UTF-16 offsets used by the TypeScript version.
/// If lowercasing changes the character count (rare non-BMP cases) we fall
/// back to a case-sensitive scan instead of risking mismatched slices.
fn build_snippet(plain: &str, query: &str) -> String {
    if plain.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = plain.chars().collect();
    let fallback = escape_html(&chars_to_string(
        &chars[..chars.len().min(SNIPPET_BEFORE + SNIPPET_AFTER)],
    ));
    let terms: Vec<&str> = query.split_whitespace().collect();
    if terms.is_empty() {
        return fallback;
    }

    let lower_chars: Vec<char> = plain.to_lowercase().chars().collect();
    let case_folds = lower_chars.len() == chars.len();
    let haystack: &[char] = if case_folds { &lower_chars } else { &chars };
    let needles: Vec<Vec<char>> = terms
        .iter()
        .map(|term| {
            if case_folds {
                term.to_lowercase().chars().collect()
            } else {
                term.chars().collect()
            }
        })
        .collect();

    let mut hit: Option<(usize, usize)> = None;
    for needle in &needles {
        if let Some(index) = find_subsequence(haystack, needle) {
            if hit.is_none_or(|(start, _)| index < start) {
                hit = Some((index, needle.len()));
            }
        }
    }
    let Some((hit_start, hit_len)) = hit else {
        return fallback;
    };

    let start = hit_start.saturating_sub(SNIPPET_BEFORE);
    let end = (hit_start + hit_len + SNIPPET_AFTER).min(chars.len());
    let window = &chars[start..end];
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < chars.len() { "…" } else { "" };

    let lower_window: Vec<char>;
    let window_lower: &[char] = if case_folds {
        lower_window = lower_chars[start..end].to_vec();
        &lower_window
    } else {
        window
    };
    let ranges = collect_ranges(window_lower, &needles);

    let mut out = String::new();
    let mut cursor = 0usize;
    for (range_start, range_end) in ranges {
        if range_start > cursor {
            out.push_str(&escape_html(&chars_to_string(&window[cursor..range_start])));
        }
        out.push_str("<mark>");
        out.push_str(&escape_html(&chars_to_string(&window[range_start..range_end])));
        out.push_str("</mark>");
        cursor = range_end;
    }
    if cursor < window.len() {
        out.push_str(&escape_html(&chars_to_string(&window[cursor..])));
    }
    format!("{prefix}{out}{suffix}")
}

/// All occurrences of every term inside the window, sorted and merged
/// (overlapping or touching ranges become one, matching TypeScript).
fn collect_ranges(window_lower: &[char], terms: &[Vec<char>]) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for term in terms {
        if term.is_empty() {
            continue;
        }
        let mut from = 0usize;
        while let Some(offset) = find_subsequence(&window_lower[from..], term) {
            let start = from + offset;
            ranges.push((start, start + term.len()));
            from = start + term.len();
        }
    }
    ranges.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    /// Desktop search schema (columns from electron/schemaInit.ts).
    const FTS_SCHEMA: &str = r#"
        CREATE TABLE notes (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT,
          sort_order INTEGER NOT NULL, updated_at TEXT NOT NULL,
          deleted_at TEXT, kind TEXT NOT NULL DEFAULT 'doc', text_cache TEXT
        );
        CREATE TABLE tree_nodes (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT,
          node_type TEXT NOT NULL, title TEXT NOT NULL, note_file_id TEXT,
          sort_order INTEGER NOT NULL, created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, deleted_at TEXT, trashed_at TEXT
        );
        CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize='unicode61');
        CREATE TABLE search_index (
          note_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL,
          title_hash TEXT NOT NULL, body_hash TEXT NOT NULL,
          indexed_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX idx_search_index_rowid ON search_index(fts_rowid);
    "#;

    /// Only the base tables: forces the degraded LIKE path.
    const LIKE_SCHEMA: &str = r#"
        CREATE TABLE notes (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT,
          sort_order INTEGER NOT NULL, updated_at TEXT NOT NULL,
          deleted_at TEXT, kind TEXT NOT NULL DEFAULT 'doc', text_cache TEXT
        );
        CREATE TABLE tree_nodes (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT,
          node_type TEXT NOT NULL, title TEXT NOT NULL, note_file_id TEXT,
          sort_order INTEGER NOT NULL, created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, deleted_at TEXT, trashed_at TEXT
        );
    "#;

    fn insert_notebook(conn: &Connection, id: &str, title: &str, parent: Option<&str>, order: i64, now: &str) {
        conn.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at) \
             VALUES(?, 'default', ?, 'notebook', ?, NULL, ?, ?, ?)",
            params![id, parent, title, order, now, now],
        )
        .unwrap();
    }

    fn insert_group(conn: &Connection, id: &str, title: &str, parent: &str, order: i64, now: &str) {
        conn.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at) \
             VALUES(?, 'default', ?, 'group', ?, NULL, ?, ?, ?)",
            params![id, parent, title, order, now, now],
        )
        .unwrap();
    }

    fn insert_note(
        conn: &Connection,
        rowid: i64,
        id: &str,
        title: &str,
        body: &str,
        parent: Option<&str>,
        updated_at: &str,
        index_fts: bool,
    ) {
        conn.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at) \
             VALUES(?, 'default', ?, 'note', ?, ?, ?, ?, ?)",
            params![id, parent, title, id, rowid, updated_at, updated_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,text_cache) VALUES(?,?,?,?,?,?)",
            params![id, title, parent, rowid, updated_at, body],
        )
        .unwrap();
        if index_fts {
            conn.execute(
                "INSERT INTO notes_fts(rowid,title,body) VALUES(?,?,?)",
                params![rowid, segment_to_index_text(title), segment_to_index_text(body)],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO search_index(note_id,fts_rowid,title_hash,body_hash,indexed_at) \
                 VALUES(?,?,?,?,?)",
                params![id, rowid, "title-hash", "body-hash", updated_at],
            )
            .unwrap();
        }
    }

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        conn: Connection,
        next: i64,
        has_fts: bool,
    }

    impl Fixture {
        fn new() -> Self {
            Self::with_schema(FTS_SCHEMA, true)
        }

        fn like_only() -> Self {
            Self::with_schema(LIKE_SCHEMA, false)
        }

        fn with_schema(schema: &str, has_fts: bool) -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("workspace-default");
            std::fs::create_dir_all(&root).unwrap();
            let conn = Connection::open(root.join("metadata.sqlite3")).unwrap();
            conn.execute_batch(schema).unwrap();
            Self { _temp: temp, root, conn, next: 0, has_fts }
        }

        fn add_notebook(&mut self, id: &str, title: &str) {
            self.next += 1;
            insert_notebook(&self.conn, id, title, None, self.next, &stamp(self.next));
        }

        fn add_group(&mut self, id: &str, title: &str, parent: &str) {
            self.next += 1;
            insert_group(&self.conn, id, title, parent, self.next, &stamp(self.next));
        }

        fn add_note(&mut self, id: &str, title: &str, body: &str, parent: Option<&str>) {
            self.next += 1;
            insert_note(
                &self.conn,
                self.next,
                id,
                title,
                body,
                parent,
                &stamp(self.next),
                self.has_fts,
            );
        }

        fn store(&self) -> SearchStore {
            SearchStore::open_workspace(&self.root).unwrap()
        }
    }

    fn stamp(day: i64) -> String {
        format!("2026-01-{day:02}T00:00:00Z")
    }

    fn ids(hits: &[NoteSearchHit]) -> Vec<String> {
        let mut ids: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
        ids.sort();
        ids
    }

    #[test]
    fn segments_cjk_per_char_and_latin_as_words() {
        // Same contract as src/core/search/segment.ts segmentToIndexText.
        assert_eq!(segment_to_index_text("欢迎Lake编辑器"), "欢 迎 Lake 编 辑 器");
        assert_eq!(segment_to_index_text("C++ 与 a.b"), "C 与 a b");
        // Query terms: Chinese phrase, Latin prefix, reserved word quoted literally.
        assert_eq!(build_match_expression("编辑器").as_deref(), Some("\"编 辑 器\""));
        assert_eq!(build_match_expression("Lak").as_deref(), Some("Lak*"));
        assert_eq!(build_match_expression("AND").as_deref(), Some("\"AND\""));
    }

    #[test]
    fn chinese_single_char_and_phrase_semantics() {
        let mut fx = Fixture::new();
        fx.add_note("n1", "Lake", "欢迎使用Lake编辑器性能测试", None);
        fx.add_note("n2", "技术记录", "这是编辑器的一个测试", None);
        fx.add_note("n3", "杂谈", "编辑遇到问题需要修复器", None);
        let store = fx.store();
        assert!(store.fts_enabled(), "FTS5 schema should take the index path");

        // Single Chinese char: any content word is indexed as one token.
        assert!(ids(&store.search("编", None).unwrap()).contains(&"n1".to_string()));
        // Two chars may span a body phrase.
        assert!(ids(&store.search("编辑", None).unwrap()).contains(&"n3".to_string()));
        // Phrase requires adjacency: n3 has 编 ... 辑 ... 器 but not 编辑器.
        assert_eq!(ids(&store.search("编辑器", None).unwrap()), vec!["n1", "n2"]);
        // Latin prefix query: Lak* hits Lake.
        assert!(ids(&store.search("Lak", None).unwrap()).contains(&"n1".to_string()));
    }

    #[test]
    fn title_and_body_hits_match_note_search_hit_shape() {
        let mut fx = Fixture::new();
        fx.add_notebook("notebook-work", "工作");
        fx.add_note("n-title", "项目计划", "正文没有关键词", Some("notebook-work"));
        fx.add_note("n-body", "其他", "这里讲同步机制", Some("notebook-work"));
        let store = fx.store();

        let hits = store.search("项目计划", None).unwrap();
        assert_eq!(hits.len(), 1);
        let hit = &hits[0];
        assert_eq!(hit.id, "n-title");
        assert_eq!(hit.kind, "note");
        assert_eq!(hit.title, "项目计划");
        assert_eq!(hit.match_type, SearchMatchType::Title);
        assert_eq!(hit.parent_title.as_deref(), Some("工作"));
        assert!(!hit.updated_at.is_empty());
        assert!(hit.snippet.contains("<mark>项目计划</mark>"));

        let body_hit = store
            .search("同步", None)
            .unwrap()
            .into_iter()
            .find(|candidate| candidate.id == "n-body")
            .expect("body hit");
        assert_eq!(body_hit.match_type, SearchMatchType::Body);
        assert!(body_hit.snippet.contains("<mark>同步</mark>"));

        // serde shape = NoteSearchHit (camelCase, lowercase matchType).
        let value = serde_json::to_value(hit).unwrap();
        assert_eq!(value["id"], "n-title");
        assert_eq!(value["kind"], "note");
        assert_eq!(value["matchType"], "title");
        assert_eq!(value["updatedAt"], "2026-01-02T00:00:00Z");
        assert_eq!(value["parentTitle"], "工作");
        assert!(value["snippet"].as_str().unwrap().contains("<mark>"));
    }

    #[test]
    fn limit_defaults_and_cap() {
        let mut fx = Fixture::new();
        for index in 0..5 {
            fx.add_note(
                &format!("n{index}"),
                &format!("文档 {index}"),
                "共同的关键词",
                None,
            );
        }
        let store = fx.store();
        assert_eq!(store.search("关键词", Some(2)).unwrap().len(), 2);
        // None / 0 = clampSearchLimit default (30), larger values are capped at 200.
        assert_eq!(store.search("关键词", None).unwrap().len(), 5);
        assert_eq!(store.search("关键词", Some(0)).unwrap().len(), 5);
        assert_eq!(store.search("关键词", Some(MAX_SEARCH_LIMIT + 100)).unwrap().len(), 5);
    }

    #[test]
    fn trash_subtree_is_excluded() {
        let mut fx = Fixture::new();
        fx.add_notebook("notebook-trash", "回收站");
        fx.add_notebook("notebook-personal", "个人");
        fx.add_group("g-trash", "回收站分组", "notebook-trash");
        fx.add_note("n-in", "秘密文档", "正文", Some("g-trash"));
        fx.add_note("n-direct", "直接文档", "正文", Some("notebook-trash"));
        fx.add_note("n-out", "正常文档", "正文", Some("notebook-personal"));
        let store = fx.store();
        assert_eq!(ids(&store.search("文档", None).unwrap()), vec!["n-out"]);
    }

    #[test]
    fn like_fallback_when_fts_tables_are_missing() {
        let mut fx = Fixture::like_only();
        fx.add_note("n1", "量子笔记", "正文讲量子纠缠", None);
        fx.add_note("n2", "100% 完成", "没有特殊字符命中", None);
        let store = fx.store();
        assert!(!store.fts_enabled(), "missing notes_fts must use LIKE");

        let title_hit = store.search("量子", None).unwrap();
        assert_eq!(title_hit.len(), 1);
        assert_eq!(title_hit[0].match_type, SearchMatchType::Title);
        assert!(title_hit[0].snippet.contains("<mark>量子</mark>"));

        let body_hit = store.search("纠缠", None).unwrap();
        assert_eq!(body_hit.len(), 1);
        assert_eq!(body_hit[0].match_type, SearchMatchType::Body);

        // LIKE wildcards are escaped, not interpreted.
        assert_eq!(ids(&store.search("100%", None).unwrap()), vec!["n2"]);
        assert_eq!(ids(&store.search("%", None).unwrap()), vec!["n2"]);
        assert!(store.search("_", None).unwrap().is_empty());
    }

    #[test]
    fn snippet_is_html_escaped() {
        let mut fx = Fixture::new();
        fx.add_note("n1", "安全", "关键词 <script>alert(1)</script>", None);
        let store = fx.store();
        let hit = store.search("关键词", None).unwrap().remove(0);
        assert!(hit.snippet.contains("<mark>关键词</mark>"));
        assert!(hit.snippet.contains("&lt;script&gt;"));
        assert!(!hit.snippet.contains("<script>"));
    }

    #[test]
    fn empty_and_punctuation_queries_do_not_error() {
        let mut fx = Fixture::new();
        fx.add_note("n1", "标题", "正文", None);
        let store = fx.store();
        for query in [
            "", "   ", "\"", "%", "_", "*", "-", "a b  c", "AND", "OR", "NOT", "NEAR",
            "C++", "a.b", "50%", "%完整%",
        ] {
            assert!(store.search(query, None).is_ok(), "query should not error: {query}");
        }
    }

    #[test]
    fn connection_is_query_only() {
        let mut fx = Fixture::new();
        fx.add_note("n1", "标题", "正文", None);
        let store = fx.store();
        let conn = store.conn.lock().unwrap();
        let query_only: i64 = conn.query_row("PRAGMA query_only", [], |row| row.get(0)).unwrap();
        assert_eq!(query_only, 1);
        let error = conn
            .execute(
                "INSERT INTO notes(id,title,sort_order,updated_at) VALUES('x','x',0,'x')",
                [],
            )
            .unwrap_err();
        assert!(
            error.to_string().contains("readonly") || error.to_string().contains("read-only"),
            "unexpected write error: {error}"
        );
    }

    #[test]
    fn reads_rows_that_only_exist_in_the_wal() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace-default");
        std::fs::create_dir_all(&root).unwrap();
        let db_path = root.join("metadata.sqlite3");
        let writer = Connection::open(&db_path).unwrap();
        writer.execute_batch(FTS_SCHEMA).unwrap();
        let journal: String = writer
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal.to_lowercase(), "wal");
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        insert_notebook(&writer, "notebook-personal", "个人", None, 1, &stamp(1));
        insert_note(
            &writer,
            2,
            "n-wal",
            "WAL 文档",
            "只存在于 WAL 的正文",
            Some("notebook-personal"),
            &stamp(2),
            true,
        );

        // Writer connection stays open, so the row is not checkpointed yet.
        let store = SearchStore::open_workspace(&root).unwrap();
        let hits = store.search("WAL", None).unwrap();
        assert_eq!(ids(&hits), vec!["n-wal"]);
        assert!(hits[0].snippet.contains("<mark>WAL</mark>"));
        drop(store);
        drop(writer);
    }
}
