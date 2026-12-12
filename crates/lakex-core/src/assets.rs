use std::{fs, path::{Path, PathBuf}, time::{SystemTime, UNIX_EPOCH}};

use crate::{assets_dir, StoreError};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAsset {
    pub filename: String,
    pub resource_ref: String,
    pub mime_type: String,
    pub size: usize,
}

fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.chars().any(|ch| ch.is_control())
}

fn unique_name(dir: &Path, original: &str) -> String {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let sanitized: String = original
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') { ch } else { '_' })
        .collect();
    let base = if sanitized.is_empty() { "asset.bin".to_string() } else { sanitized };
    let mut candidate = format!("{stamp}_{base}");
    let mut index = 1;
    while dir.join(&candidate).exists() {
        candidate = format!("{stamp}_{index}_{base}");
        index += 1;
    }
    candidate
}

/// Write one uploaded note asset into note-assets/{noteId}/. The caller builds the URL.
pub fn save_note_asset(
    workspace_root: &Path,
    note_id: &str,
    filename: &str,
    bytes: &[u8],
) -> Result<SavedAsset, StoreError> {
    if !safe_segment(note_id) {
        return Err(StoreError::InvalidId(note_id.to_string()));
    }
    let dir = assets_dir(workspace_root, note_id);
    fs::create_dir_all(&dir)?;
    let name = unique_name(&dir, filename);
    let path: PathBuf = dir.join(&name);
    fs::write(&path, bytes)?;
    let mime = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    Ok(SavedAsset { filename: name.clone(), resource_ref: name, mime_type: mime, size: bytes.len() })
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_asset_with_safe_unique_name() {
        let temp = tempfile::tempdir().unwrap();
        let saved = save_note_asset(temp.path(), "n1", "../evil.png", b"png-bytes").unwrap();
        assert_eq!(saved.mime_type, "image/png");
        assert_eq!(saved.size, 9);
        assert!(!saved.filename.contains('/'));
        assert!(temp.path().join("note-assets/n1").join(&saved.filename).exists());
        assert!(save_note_asset(temp.path(), "../n1", "a.png", b"x").is_err());
    }
}
