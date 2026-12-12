use std::{env, path::{Path, PathBuf}};

pub const WORKSPACE_ID: &str = "default";
pub const WORKSPACE_DIR: &str = "workspace-default";
pub const TRASH_NOTEBOOK_ID: &str = "notebook-trash";

/// Desktop data root. The environment override is the migration/test seam.
/// Dev and release use the same names as the Electron app so existing data is opened in place.
pub fn default_data_root() -> PathBuf {
    if let Some(value) = env::var_os("LAKE_USER_DATA") {
        if !value.is_empty() {
            return PathBuf::from(value);
        }
    }
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    let name = if cfg!(debug_assertions) {
        "lakex-local-notes-tauri-dev"
    } else {
        "lakex-local-notes-tauri"
    };
    base.join(name)
}

pub fn workspace_root(data_root: &Path) -> PathBuf {
    data_root.join(WORKSPACE_DIR)
}

pub fn database_path(workspace_root: &Path) -> PathBuf {
    workspace_root.join("metadata.sqlite3")
}

pub fn kind_dir(kind: &str) -> (&'static str, &'static str) {
    match kind {
        "usheet" => ("usheets", ".usheet.json"),
        "bitable" => ("bitables", ".bitable.json"),
        "board" => ("boards", ".board.json"),
        "ink" => ("inks", ".ink.json"),
        _ => ("notes", ".lake"),
    }
}

pub fn note_body_path(workspace_root: &Path, kind: &str, id: &str) -> PathBuf {
    let (dir, ext) = kind_dir(kind);
    workspace_root.join(dir).join(format!("{id}{ext}"))
}

pub fn assets_dir(workspace_root: &Path, note_id: &str) -> PathBuf {
    workspace_root.join("note-assets").join(note_id)
}
