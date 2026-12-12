use std::{path::PathBuf, sync::Arc};

use lakex_core::{
    MobileStore, NoteDocument, NotePaths, SaveOutcome, Store, StoreError, TreeNode, WorkspaceSnapshot,
};

/// Platform backend. Both variants expose the same read DTO surface; writes are desktop-only
/// until the mobile write plane lands.
#[allow(dead_code)]
pub enum Backend {
    Desktop(Arc<Store>),
    Mobile(Arc<MobileStore>),
}

impl Backend {
    pub fn open_desktop(data_root: &std::path::Path) -> Result<Self, StoreError> {
        Ok(Self::Desktop(Arc::new(Store::open(data_root)?)))
    }

    #[allow(dead_code)]
    pub fn open_mobile(data_dir: &std::path::Path) -> Result<Self, StoreError> {
        // Legacy Capacitor data is still readable for verification; a fresh new-app install
        // (new applicationId, no Capacitor files) initializes a desktop-layout workspace so the
        // full Rust write plane and the current desktop UI work without a Java bridge.
        let legacy_db = data_dir
            .join("databases")
            .join("lakex-local-notes-mobileSQLite.db");
        if legacy_db.exists() {
            Ok(Self::Mobile(Arc::new(MobileStore::open(data_dir)?)))
        } else {
            Ok(Self::Desktop(Arc::new(Store::open(data_dir)?)))
        }
    }

    pub fn bootstrap(&self) -> Result<WorkspaceSnapshot, StoreError> {
        match self {
            Self::Desktop(store) => store.bootstrap(),
            Self::Mobile(store) => store.bootstrap(),
        }
    }

    pub fn list_tree_nodes(&self) -> Result<Vec<TreeNode>, StoreError> {
        match self {
            Self::Desktop(store) => store.list_tree_nodes(),
            Self::Mobile(store) => store.list_tree_nodes(),
        }
    }

    pub fn read_note(&self, id: &str) -> Result<NoteDocument, StoreError> {
        match self {
            Self::Desktop(store) => store.read_note(id),
            Self::Mobile(store) => store.read_note(id),
        }
    }

    pub fn note_paths(&self, id: &str) -> Result<NotePaths, StoreError> {
        match self {
            Self::Desktop(store) => store.note_paths(id),
            Self::Mobile(store) => store.note_paths(id),
        }
    }

    pub fn save_note(
        &self,
        id: &str,
        title: &str,
        content: &str,
        base_hash: Option<&str>,
    ) -> Result<SaveOutcome, String> {
        match self {
            Self::Desktop(store) => store
                .save_note(id, title, content, base_hash)
                .map_err(|error| error.to_string()),
            Self::Mobile(_) => Err("移动端写平面尚未迁移".to_string()),
        }
    }

    pub fn asset_root(&self) -> PathBuf {
        match self {
            Self::Desktop(store) => store.workspace_root().to_path_buf(),
            Self::Mobile(store) => store.files_root().to_path_buf(),
        }
    }

    pub fn desktop_store(&self) -> Result<&Arc<Store>, String> {
        match self {
            Self::Desktop(store) => Ok(store),
            Self::Mobile(_) => Err("该命令仅支持桌面端".to_string()),
        }
    }
}
