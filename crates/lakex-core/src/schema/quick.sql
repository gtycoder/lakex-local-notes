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
      , restore_pending_at TEXT);
CREATE TABLE quick_note_assets (
        id TEXT PRIMARY KEY,
        quick_note_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        size INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        FOREIGN KEY (quick_note_id) REFERENCES quick_notes(id) ON DELETE CASCADE
      );
CREATE UNIQUE INDEX idx_quick_note_assets_file ON quick_note_assets(quick_note_id, filename);
CREATE TABLE quick_note_sync_base (
        quick_note_id TEXT PRIMARY KEY,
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
CREATE TABLE quick_note_conversions (
        source_quick_note_id TEXT PRIMARY KEY,
        target_note_id TEXT NOT NULL,
        target_notebook_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','target_created','source_deleted_waiting_sync','complete')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE quick_note_file_ops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_type TEXT NOT NULL,
        quick_note_id TEXT NOT NULL,
        old_content_path TEXT,
        new_content_path TEXT,
        old_assets_path TEXT,
        new_assets_path TEXT,
        staging_key TEXT,
        content_hash TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        error_message TEXT
      );
CREATE VIRTUAL TABLE quick_notes_fts USING fts5(body, tags, tokenize='unicode61')
/* quick_notes_fts(body,tags) */;
CREATE TABLE quick_notes_search_index (quick_note_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL, text_hash TEXT NOT NULL, text_cache TEXT NOT NULL, tags TEXT NOT NULL, indexed_at TEXT NOT NULL);
CREATE UNIQUE INDEX idx_quick_notes_search_rowid ON quick_notes_search_index(fts_rowid);
CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
CREATE INDEX idx_tags_order ON tags(deleted_at, pinned, sort_order, name);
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
CREATE INDEX idx_tag_links_tag ON tag_links(tag_id);
CREATE INDEX idx_tag_links_target ON tag_links(target_kind, target_id);
CREATE INDEX idx_tags_local_order ON tags(deleted_at, sort_order, name);
CREATE TABLE tag_storage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
