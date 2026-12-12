use std::{fs, io::{Read, Write}, path::PathBuf};

use chrono::{SecondsFormat, Utc};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::{note_body_path, HistoryError, NoteHistoryEntry, Store, StoreHistoryRead};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

const HISTORY_DIR: &str = "history";

fn hash_hex(bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(bytes);
    format!("{:x}", digest.finalize())
}

fn safe_segment(value: &str) -> bool {
    !value.is_empty() && value != "." && value != ".." && !value.contains('/') && !value.contains('\\')
}

impl Store {
    /// Create a gzip history snapshot. Returns None when the same note+hash already has a row.
    pub fn create_history_snapshot(
        &self,
        note_id: &str,
        content: Option<&str>,
        protected_days: Option<u32>,
    ) -> Result<Option<i64>, HistoryError> {
        if !safe_segment(note_id) {
            return Err(HistoryError::InvalidFilePath(note_id.to_string()));
        }
        let root = self.workspace_root().to_path_buf();
        let conn = self.lock().map_err(|error| HistoryError::Transaction(error.to_string()))?;
        let kind: Option<String> = conn
            .query_row("SELECT kind FROM notes WHERE id=?1", [note_id], |row| row.get(0))
            .optional()
            .map_err(HistoryError::Sqlite)?;
        let Some(kind) = kind else { return Ok(None); };
        let body_path = note_body_path(self.workspace_root(), &kind, note_id);
        let body = match content {
            Some(value) => value.to_string(),
            None => match fs::read_to_string(&body_path) {
                Ok(value) => value,
                Err(_) => return Ok(None),
            },
        };
        let hash = hash_hex(body.as_bytes());
        let duplicate: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM note_history WHERE note_id=?1 AND content_hash=?2)",
                params![note_id, hash],
                |row| row.get(0),
            )
            .map_err(HistoryError::Sqlite)?;
        if duplicate {
            return Ok(None);
        }
        let mut gz = Vec::new();
        {
            let mut encoder = GzEncoder::new(&mut gz, Compression::default());
            encoder.write_all(body.as_bytes()).map_err(|error| HistoryError::Io(error))?;
            encoder.finish().map_err(|error| HistoryError::Io(error))?;
        }
        let stamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true).replace([':', 'T'], "-");
        let filename = format!("{}-{}-{}.body.gz", &stamp[..19], &hash[..16], std::process::id());
        let rel = PathBuf::from(HISTORY_DIR).join(note_id).join(&filename);
        let abs = root.join(&rel);
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).map_err(HistoryError::Io)?;
        }
        fs::write(&abs, &gz).map_err(HistoryError::Io)?;
        let mut created = now_iso();
        let last: Option<String> = conn
            .query_row(
                "SELECT created_at FROM note_history WHERE note_id=?1 ORDER BY created_at DESC LIMIT 1",
                [note_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(HistoryError::Sqlite)?;
        if let Some(last) = last {
            if created <= last {
                created = chrono::DateTime::parse_from_rfc3339(&last)
                    .map(|value| (value + chrono::Duration::milliseconds(1)).to_rfc3339_opts(SecondsFormat::Millis, true))
                    .unwrap_or(created);
            }
        }
        let protected_until = protected_days.filter(|days| *days > 0).map(|days| {
            (Utc::now() + chrono::Duration::days(days as i64)).to_rfc3339_opts(SecondsFormat::Millis, true)
        });
        conn.execute(
            "INSERT INTO note_history(note_id,file_path,content_hash,created_at,size,refs_json,ref_count,protected_until) VALUES(?1,?2,?3,?4,?5,'[]',0,?6)",
            params![note_id, rel.to_string_lossy(), hash, created, gz.len(), protected_until],
        )
        .map_err(HistoryError::Sqlite)?;
        Ok(Some(conn.last_insert_rowid()))
    }

    pub fn restore_history(&self, history_id: i64) -> Result<(), HistoryError> {
        let root = self.workspace_root().to_path_buf();
        let (note_id, rel, kind): (String, String, String) = {
            let conn = self.lock().map_err(|error| HistoryError::Transaction(error.to_string()))?;
            conn.query_row(
                "SELECT h.note_id,h.file_path,n.kind FROM note_history h LEFT JOIN notes n ON n.id=h.note_id WHERE h.id=?1",
                [history_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, Option<String>>(2)?.unwrap_or_else(|| "doc".to_string()))),
            )
            .optional()
            .map_err(HistoryError::Sqlite)?
            .ok_or_else(|| HistoryError::NotFound(format!("history#{history_id}")))?
        };
        if !safe_segment(&note_id) || rel.contains("..") {
            return Err(HistoryError::InvalidFilePath(rel));
        }
        let bytes = fs::read(root.join(&rel)).map_err(|_| HistoryError::SnapshotFileMissing(rel.clone()))?;
        let mut decoder = GzDecoder::new(bytes.as_slice());
        let mut body = String::new();
        decoder.read_to_string(&mut body).map_err(|error| HistoryError::CorruptSnapshot(error.to_string()))?;
        let _ = self.create_history_snapshot(&note_id, None, None);
        let body_path = note_body_path(self.workspace_root(), &kind, &note_id);
        fs::write(&body_path, &body).map_err(HistoryError::Io)?;
        let now = now_iso();
        let conn = self.lock().map_err(|error| HistoryError::Transaction(error.to_string()))?;
        conn.execute("UPDATE notes SET is_dirty=1, updated_at=?2, text_cache=NULL, md_cache=NULL WHERE id=?1", params![note_id, now])
            .map_err(HistoryError::Sqlite)?;
        conn.execute("UPDATE tree_nodes SET is_dirty=1 WHERE id=?1", [note_id]).map_err(HistoryError::Sqlite)?;
        Ok(())
    }

    pub fn delete_history(&self, history_id: i64) -> Result<(), HistoryError> {
        let root = self.workspace_root().to_path_buf();
        let rel: Option<String> = {
            let conn = self.lock().map_err(|error| HistoryError::Transaction(error.to_string()))?;
            let rel = conn.query_row("SELECT file_path FROM note_history WHERE id=?1", [history_id], |row| row.get(0)).optional().map_err(HistoryError::Sqlite)?;
            conn.execute("DELETE FROM note_history WHERE id=?1", [history_id]).map_err(HistoryError::Sqlite)?;
            rel
        };
        if let Some(rel) = rel {
            let _ = fs::remove_file(root.join(rel));
        }
        Ok(())
    }

    pub fn list_history(&self, note_id: &str) -> Result<Vec<NoteHistoryEntry>, HistoryError> {
        self.history_store().map_err(|error| HistoryError::Transaction(error.to_string()))?.list_note_history(note_id)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CreateNote, StoreWritePlane};

    #[test]
    fn snapshot_restore_delete_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        let node = {
            let mut plane = store.write_plane().unwrap();
            plane.create_note(&CreateNote {
                id: "history-note",
                title: "历史测试",
                parent_id: Some("notebook-welcome"),
                kind: "doc",
                sort_order: None,
            }).unwrap()
        };
        assert_eq!(node.id, "history-note");
        let original = store.read_note("history-note").unwrap().content;
        let history_id = store.create_history_snapshot("history-note", None, None).unwrap().expect("snapshot");
        assert_eq!(store.list_history("history-note").unwrap().len(), 1);
        store.save_note("history-note", "历史测试", "<p>new body</p>", None).unwrap();
        store.restore_history(history_id).unwrap();
        assert_eq!(store.read_note("history-note").unwrap().content, original);
        store.delete_history(history_id).unwrap();
        // restore 前会为“恢复前版本”再留一档（可反悔），所以删除被恢复的那条后仍有 1 条。
        let remaining = store.list_history("history-note").unwrap();
        assert_eq!(remaining.len(), 1);
        store.delete_history(remaining[0].id).unwrap();
        assert!(store.list_history("history-note").unwrap().is_empty());
    }
}
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCleanupOutcome {
    pub deleted_snapshots: usize,
    pub freed_bytes: u64,
}

impl Store {
    /// Retention cleanup: per note keep newest maxSnapshots and drop older than retentionDays.
    pub fn cleanup_history(&self, max_snapshots: i64, retention_days: i64) -> Result<HistoryCleanupOutcome, HistoryError> {
        let root = self.workspace_root().to_path_buf();
        let now = Utc::now();
        let cutoff = (now - chrono::Duration::days(retention_days.max(1))).to_rfc3339_opts(SecondsFormat::Millis, true);
        let conn = self.lock().map_err(|error| HistoryError::Transaction(error.to_string()))?;
        let notes: Vec<String> = {
            let mut stmt = conn.prepare("SELECT DISTINCT note_id FROM note_history")?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut outcome = HistoryCleanupOutcome::default();
        for note_id in notes {
            let rows: Vec<(i64, String, String, Option<String>)> = {
                let mut stmt = conn.prepare("SELECT id,file_path,created_at,protected_until FROM note_history WHERE note_id=? ORDER BY created_at DESC")?;
                let mapped = stmt.query_map([&note_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
                mapped.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let now_iso = now.to_rfc3339_opts(SecondsFormat::Millis, true);
            for (index, (id, rel, created, protected)) in rows.iter().enumerate() {
                if protected.as_deref().map(|value| value > now_iso.as_str()).unwrap_or(false) {
                    continue;
                }
                if index < max_snapshots.max(1) as usize && created >= &cutoff {
                    continue;
                }
                let path = root.join(rel);
                if let Ok(meta) = fs::metadata(&path) {
                    outcome.freed_bytes += meta.len();
                }
                let _ = fs::remove_file(&path);
                conn.execute("DELETE FROM note_history WHERE id=?1", [id])?;
                outcome.deleted_snapshots += 1;
            }
        }
        Ok(outcome)
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;
    use crate::{CreateNote, StoreWritePlane};

    #[test]
    fn cleanup_keeps_newest_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        {
            let mut plane = store.write_plane().unwrap();
            plane.create_note(&CreateNote { id: "cleanup-note", title: "清理测试", parent_id: Some("notebook-welcome"), kind: "doc", sort_order: None }).unwrap();
        }
        store.create_history_snapshot("cleanup-note", Some("<p>old</p>"), None).unwrap().unwrap();
        store.create_history_snapshot("cleanup-note", Some("<p>new</p>"), None).unwrap().unwrap();
        assert_eq!(store.list_history("cleanup-note").unwrap().len(), 2);
        let outcome = store.cleanup_history(1, 30).unwrap();
        assert_eq!(outcome.deleted_snapshots, 1);
        assert_eq!(store.list_history("cleanup-note").unwrap().len(), 1);
    }
}
