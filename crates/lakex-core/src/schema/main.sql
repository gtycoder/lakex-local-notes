CREATE TABLE notes (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT,
        sort_order INTEGER NOT NULL, updated_at TEXT NOT NULL,
        is_conflict INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        kind TEXT NOT NULL DEFAULT 'doc',
        is_locked INTEGER NOT NULL DEFAULT 0,
        locked_at TEXT,
        md_cache TEXT,
        text_cache TEXT,
        restore_pending_at TEXT,
        trashed_at TEXT,
        deleted_from_parent_id TEXT,
        is_purged INTEGER NOT NULL DEFAULT 0,
        is_dirty INTEGER NOT NULL DEFAULT 0,
        cloud_deleted INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tree_nodes (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT,
        node_type TEXT NOT NULL CHECK(node_type IN ('notebook','group','note')),
        title TEXT NOT NULL, note_file_id TEXT, sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
        is_conflict INTEGER NOT NULL DEFAULT 0,
        icon TEXT,
        trashed_at TEXT,
        deleted_from_parent_id TEXT,
        is_purged INTEGER NOT NULL DEFAULT 0,
        is_dirty INTEGER NOT NULL DEFAULT 0,
        cloud_deleted INTEGER NOT NULL DEFAULT 0, space TEXT,
        CHECK((node_type IN ('notebook','group') AND note_file_id IS NULL) OR (node_type = 'note' AND note_file_id IS NOT NULL))
      );
CREATE INDEX idx_tree_nodes_parent ON tree_nodes(workspace_id,parent_id,deleted_at,sort_order);
CREATE INDEX idx_tree_nodes_note_file ON tree_nodes(note_file_id);
CREATE TABLE orphan_assets (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        note_id     TEXT NOT NULL,
        filename    TEXT NOT NULL,
        file_path   TEXT NOT NULL,
        size        INTEGER NOT NULL,
        mime_type   TEXT NOT NULL,
        detected_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
CREATE UNIQUE INDEX idx_orphan_path ON orphan_assets(file_path);
CREATE TABLE deleted_notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        parent_id TEXT,
        sort_order INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        node_type TEXT NOT NULL DEFAULT 'note',
        purged_at TEXT
      );
CREATE TABLE note_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        note_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        size INTEGER NOT NULL,
        refs_json TEXT NOT NULL,
        ref_count INTEGER NOT NULL,
        protected_until TEXT
      );
CREATE INDEX idx_note_history_note ON note_history(note_id, created_at DESC);
CREATE TABLE s3_gc_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        action TEXT NOT NULL,
        key TEXT NOT NULL,
        reason TEXT NOT NULL,
        commit_id TEXT,
        device_id TEXT,
        ok INTEGER NOT NULL
      );
CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize='unicode61')
/* notes_fts(title,body) */;
CREATE TABLE search_index (note_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL, title_hash TEXT NOT NULL, body_hash TEXT NOT NULL, indexed_at TEXT NOT NULL);
CREATE UNIQUE INDEX idx_search_index_rowid ON search_index(fts_rowid);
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
CREATE TABLE history_fallback_state (
        note_id TEXT PRIMARY KEY,
        last_body_mtime_ms INTEGER NOT NULL,
        last_attempt_at TEXT NOT NULL,
        -- P2-A：连续失败次数 + 退避到期时间（指数退避，成功清零）。
        fail_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT
      );
CREATE TABLE sync_conflicts (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        space TEXT NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        title TEXT,
        local_hash TEXT,
        remote_hash TEXT,
        history_ref TEXT,
        acked_at TEXT,
        resolved_at TEXT,
        resolution TEXT
      );
CREATE INDEX idx_sync_conflicts_at ON sync_conflicts(at DESC);
CREATE TABLE ai_writing_conversations (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'chat',
        title TEXT NOT NULL,
        prompt_text TEXT,
        doc_refs TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE ai_writing_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        reasoning TEXT,
        duration_ms INTEGER,
        stopped INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL
      , attach_refs TEXT);
CREATE INDEX ai_writing_messages_conversation ON ai_writing_messages(conversation_id, sort_order);
