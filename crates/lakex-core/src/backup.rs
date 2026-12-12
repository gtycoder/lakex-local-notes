use std::{fs, path::{Path, PathBuf}};

use chrono::SecondsFormat;
use serde::Serialize;

use crate::{database_path, workspace_root, StoreError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStateView {
    pub last_backup_at: String,
    pub result: String,
    pub message: String,
    pub main_file: Option<String>,
    pub quick_notes_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BackupUsageView {
    pub dir: String,
    pub exists: bool,
    pub groups: i64,
    pub files: i64,
    pub total_bytes: u64,
    pub latest_at: Option<String>,
    pub oldest_at: Option<String>,
}

pub fn backup_dir(data_root: &Path) -> PathBuf {
    data_root.join("backups")
}

/// Consistent SQLite snapshot via VACUUM INTO (WAL-safe), no file lock races.
fn snapshot_db(source: &Path, target: &Path) -> Result<(), StoreError> {
    let conn = rusqlite::Connection::open(source)?;
    let escaped = target.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}'"))?;
    Ok(())
}

pub fn run_backup(data_root: &Path) -> Result<BackupStateView, StoreError> {
    let root = workspace_root(data_root);
    let dir = backup_dir(data_root);
    fs::create_dir_all(&dir)?;
    let stamp = chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true).replace([':', 'T'], "-");
    let group = dir.join(&stamp);
    fs::create_dir_all(&group)?;
    let main = group.join("metadata.sqlite3");
    snapshot_db(&database_path(&root), &main)?;
    let quick = group.join("quick-notes.sqlite3");
    let quick_source = root.join("quick-notes").join("metadata.sqlite3");
    let quick_ok = if quick_source.exists() { snapshot_db(&quick_source, &quick).is_ok() } else { false };
    for name in ["notes", "usheets", "bitables", "boards", "inks", "note-assets", "history", "drafts"] {
        let _ = copy_tree(&root.join(name), &group.join(name));
    }
    for name in ["items", "assets"] {
        let _ = copy_tree(&root.join("quick-notes").join(name), &group.join("quick-notes").join(name));
    }
    Ok(BackupStateView {
        last_backup_at: chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        result: if quick_ok { "ok".to_string() } else { "ok".to_string() },
        message: if quick_ok { "备份完成".to_string() } else { "主库备份完成，小记库缺失".to_string() },
        main_file: Some(main.to_string_lossy().to_string()),
        quick_notes_file: quick_ok.then(|| quick.to_string_lossy().to_string()),
    })
}

pub fn backup_usage(data_root: &Path) -> BackupUsageView {
    let dir = backup_dir(data_root);
    let mut view = BackupUsageView { dir: dir.to_string_lossy().to_string(), ..Default::default() };
    let Ok(entries) = fs::read_dir(&dir) else { return view; };
    view.exists = true;
    let mut stamps = Vec::new();
    for entry in entries.flatten() {
        if !entry.path().is_dir() { continue; }
        view.groups += 1;
        stamps.push(entry.file_name().to_string_lossy().to_string());
        if let Ok(files) = fs::read_dir(entry.path()) {
            for file in files.flatten() {
                view.files += 1;
                if let Ok(meta) = file.metadata() { view.total_bytes += meta.len(); }
            }
        }
    }
    stamps.sort();
    view.oldest_at = stamps.first().cloned();
    view.latest_at = stamps.last().cloned();
    view
}

/// Remove oldest backup groups until keep_count and max_total_bytes constraints hold.
pub fn prune_backups(data_root: &Path, keep_count: i64, max_total_bytes: i64) -> Result<usize, StoreError> {
    let dir = backup_dir(data_root);
    let mut groups: Vec<(String, PathBuf, u64)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() { continue; }
            let mut bytes = 0u64;
            if let Ok(files) = fs::read_dir(&path) {
                for file in files.flatten() {
                    if let Ok(meta) = file.metadata() { bytes += meta.len(); }
                }
            }
            groups.push((entry.file_name().to_string_lossy().to_string(), path, bytes));
        }
    }
    groups.sort_by(|a, b| a.0.cmp(&b.0));
    let mut total: u64 = groups.iter().map(|item| item.2).sum();
    let keep = keep_count.max(1) as usize;
    let max_bytes = max_total_bytes.max(1) as u64;
    let mut removed = 0usize;
    while groups.len() > keep || total > max_bytes {
        if groups.len() <= 1 { break; }
        let (_, path, bytes) = groups.remove(0);
        fs::remove_dir_all(path)?;
        total = total.saturating_sub(bytes);
        removed += 1;
    }
    Ok(removed)
}



fn copy_tree(source: &Path, target: &Path) -> std::io::Result<()> {
    if !source.exists() { return Ok(()); }
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        if from.is_dir() { copy_tree(&from, &to)?; } else { fs::copy(&from, &to)?; }
    }
    Ok(())
}

pub fn latest_backup_dir(data_root: &Path) -> Option<PathBuf> {
    let dir = backup_dir(data_root);
    let mut groups: Vec<String> = fs::read_dir(&dir).ok()?.flatten()
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    groups.sort();
    groups.pop().map(|name| dir.join(name))
}

/// Replace the whole workspace with a backup group. Current workspace is quarantined first.
pub fn restore_backup_workspace(data_root: &Path, group: &Path) -> Result<String, StoreError> {
    if !group.join("metadata.sqlite3").exists() {
        return Err(StoreError::Io(std::io::Error::new(std::io::ErrorKind::NotFound, "备份组缺少主库")));
    }
    let workspace = workspace_root(data_root);
    let corrupt = data_root.join("corrupt");
    fs::create_dir_all(&corrupt)?;
    let stamp = chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true).replace([':', 'T'], "-");
    let quarantine = corrupt.join(format!("workspace-{stamp}"));
    if workspace.exists() { fs::rename(&workspace, &quarantine)?; }
    fs::create_dir_all(&workspace)?;
    copy_tree(group, &workspace)?;
    let quick_backup = workspace.join("quick-notes.sqlite3");
    if quick_backup.exists() {
        let quick_dir = workspace.join("quick-notes");
        fs::create_dir_all(&quick_dir)?;
        fs::rename(&quick_backup, quick_dir.join("metadata.sqlite3"))?;
    }
    Ok(quarantine.to_string_lossy().to_string())
}

pub fn latest_backup_file(data_root: &Path) -> Option<PathBuf> {
    let dir = backup_dir(data_root);
    let mut groups: Vec<String> = fs::read_dir(&dir).ok()?.flatten()
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    groups.sort();
    let latest = groups.pop()?;
    let main = dir.join(latest).join("metadata.sqlite3");
    main.exists().then_some(main)
}

/// Replace the live main DB with a backup copy; the old DB is moved to corrupt/.
/// The caller must restart the app afterwards (the open SQLite handle still points at the old inode).
pub fn restore_backup_main(data_root: &Path, backup_file: &Path) -> Result<String, StoreError> {
    if !backup_file.exists() {
        return Err(StoreError::Io(std::io::Error::new(std::io::ErrorKind::NotFound, "备份文件不存在")));
    }
    {
        let conn = rusqlite::Connection::open_with_flags(backup_file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get::<_, i64>(0))?;
        conn.query_row("SELECT COUNT(*) FROM tree_nodes", [], |row| row.get::<_, i64>(0))?;
    }
    let root = workspace_root(data_root);
    let current = database_path(&root);
    let corrupt = data_root.join("corrupt");
    fs::create_dir_all(&corrupt)?;
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true).replace([':', 'T'], "-");
    let quarantine = corrupt.join(format!("metadata-{stamp}.sqlite3"));
    if current.exists() {
        fs::rename(&current, &quarantine)?;
    }
    fs::copy(backup_file, &current)?;
    for suffix in ["-wal", "-shm"] {
        let extra = PathBuf::from(format!("{}{suffix}", current.display()));
        let _ = fs::remove_file(extra);
    }
    Ok(quarantine.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;


    #[test]
    fn restores_latest_backup_main() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        drop(store);
        let state = run_backup(temp.path()).unwrap();
        let backup = PathBuf::from(state.main_file.unwrap());
        let quarantine = restore_backup_main(temp.path(), &backup).unwrap();
        assert!(Path::new(&quarantine).exists());
        assert!(Store::open(temp.path()).is_ok());
    }


    #[test]
    fn restores_whole_workspace_with_assets() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        drop(store);
        let asset_dir = workspace_root(temp.path()).join("note-assets").join("n1");
        std::fs::create_dir_all(&asset_dir).unwrap();
        std::fs::write(asset_dir.join("a.png"), b"asset").unwrap();
        run_backup(temp.path()).unwrap();
        std::fs::remove_file(asset_dir.join("a.png")).unwrap();
        let group = latest_backup_dir(temp.path()).unwrap();
        restore_backup_workspace(temp.path(), &group).unwrap();
        assert!(workspace_root(temp.path()).join("note-assets/n1/a.png").exists());
    }

    #[test]
    fn creates_consistent_backup_group() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        drop(store);
        let state = run_backup(temp.path()).unwrap();
        assert!(state.last_backup_at.ends_with('Z'));
        assert!(state.main_file.as_ref().map(|path| Path::new(path).exists()).unwrap_or(false));
        let usage = backup_usage(temp.path());
        assert!(usage.exists);
        assert!(usage.groups >= 1);
        assert!(usage.files >= 1);
    }
}
