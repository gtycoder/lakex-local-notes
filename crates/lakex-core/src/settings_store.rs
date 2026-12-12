use std::{fs, path::Path};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{workspace_root, DesktopS3Settings, SecretCipher};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySettingsView {
    pub max_snapshots: i64,
    pub retention_days: i64,
    pub cleanup_interval_hours: i64,
    pub snapshot_interval_minutes: i64,
}

impl Default for HistorySettingsView {
    fn default() -> Self {
        Self { max_snapshots: 100, retention_days: 30, cleanup_interval_hours: 24, snapshot_interval_minutes: 10 }
    }
}

pub fn get_history_settings(data_root: &Path) -> Result<HistorySettingsView, String> {
    let conn = open_db(data_root)?;
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key='history_settings'", [], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(raw.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default())
}

pub fn save_history_settings(data_root: &Path, settings: &HistorySettingsView) -> Result<(), String> {
    let conn = open_db(data_root)?;
    conn.execute(
        "INSERT INTO settings(key,value) VALUES('history_settings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![serde_json::to_string(settings).map_err(|error| error.to_string())?],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettingsView {
    pub enabled: bool,
    pub auto_mode: String,
    pub auto_interval_minutes: i64,
    #[serde(default)]
    pub defer_assets: bool,
}

impl Default for SyncSettingsView {
    fn default() -> Self {
        Self { enabled: false, auto_mode: "manual".to_string(), auto_interval_minutes: 30, defer_assets: false }
    }
}

fn open_db(data_root: &Path) -> Result<Connection, String> {
    let db = workspace_root(data_root).join("metadata.sqlite3");
    let conn = Connection::open(&db).map_err(|error| error.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|error| error.to_string())?;
    Ok(conn)
}

pub fn save_s3_settings(data_root: &Path, settings: &DesktopS3Settings) -> Result<(), String> {
    let cipher = SecretCipher::open(data_root)?;
    let mut stored = serde_json::to_value(settings).map_err(|error| error.to_string())?;
    if let Some(object) = stored.as_object_mut() {
        object.insert("secretAccessKey".to_string(), serde_json::Value::String(cipher.encrypt(&settings.secret_access_key)?));
    }
    let conn = open_db(data_root)?;
    conn.execute(
        "INSERT INTO settings(key,value) VALUES('s3_settings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![serde_json::to_string(&stored).map_err(|error| error.to_string())?],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn get_sync_settings(data_root: &Path) -> Result<SyncSettingsView, String> {
    let conn = open_db(data_root)?;
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key='sync_settings'", [], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(raw
        .and_then(|value| serde_json::from_str(&value).ok())
        .unwrap_or_default())
}

pub fn save_sync_settings(data_root: &Path, settings: &SyncSettingsView) -> Result<SyncSettingsView, String> {
    let conn = open_db(data_root)?;
    conn.execute(
        "INSERT INTO settings(key,value) VALUES('sync_settings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![serde_json::to_string(settings).map_err(|error| error.to_string())?],
    )
    .map_err(|error| error.to_string())?;
    Ok(settings.clone())
}

/// Ensure a machine.key exists for a brand-new app. Existing keys are never rotated.
pub fn ensure_machine_key(data_root: &Path) -> Result<(), String> {
    let path = data_root.join("machine.key");
    if path.exists() {
        let bytes = fs::read(&path).map_err(|error| error.to_string())?;
        if bytes.len() != 32 {
            return Err(format!("machine.key 长度无效: {}", bytes.len()));
        }
        return Ok(());
    }
    fs::create_dir_all(data_root).map_err(|error| error.to_string())?;
    let mut key = [0u8; 32];
    getrandom::getrandom(&mut key).map_err(|error| error.to_string())?;
    let tmp = data_root.join("machine.key.tmp");
    fs::write(&tmp, key).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|error| error.to_string())?;
    Ok(())
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileScanSettingsView {
    pub interval_hours: i64,
}

impl Default for FileScanSettingsView {
    fn default() -> Self { Self { interval_hours: 24 } }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSettingsView {
    pub enabled: bool,
    pub interval_days: i64,
    pub keep_count: i64,
    pub max_total_bytes: i64,
}

impl Default for BackupSettingsView {
    fn default() -> Self {
        Self { enabled: false, interval_days: 1, keep_count: 7, max_total_bytes: 1_073_741_824 }
    }
}

fn read_json_setting<T: serde::de::DeserializeOwned + Default>(data_root: &Path, key: &str) -> Result<T, String> {
    let conn = open_db(data_root)?;
    let raw: Option<String> = conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |row| row.get(0)).optional().map_err(|error| error.to_string())?;
    Ok(raw.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default())
}

fn write_json_setting<T: Serialize>(data_root: &Path, key: &str, value: &T) -> Result<(), String> {
    let conn = open_db(data_root)?;
    conn.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key, serde_json::to_string(value).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
    Ok(())
}

pub fn get_file_scan_settings(data_root: &Path) -> Result<FileScanSettingsView, String> {
    read_json_setting(data_root, "file_scan_settings")
}

pub fn save_file_scan_settings(data_root: &Path, value: &FileScanSettingsView) -> Result<(), String> {
    write_json_setting(data_root, "file_scan_settings", value)
}

pub fn get_backup_settings(data_root: &Path) -> Result<BackupSettingsView, String> {
    read_json_setting(data_root, "backup_settings")
}

pub fn save_backup_settings(data_root: &Path, value: &BackupSettingsView) -> Result<(), String> {
    write_json_setting(data_root, "backup_settings", value)
}


pub fn current_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastHistoryCleanupView {
    pub at: String,
    pub deleted_snapshots: i64,
    pub freed_bytes: i64,
}

pub fn get_last_history_cleanup(data_root: &Path) -> Result<Option<LastHistoryCleanupView>, String> {
    let conn = open_db(data_root)?;
    let raw: Option<String> = conn.query_row("SELECT value FROM settings WHERE key='last_history_cleanup'", [], |row| row.get(0)).optional().map_err(|error| error.to_string())?;
    Ok(raw.and_then(|value| serde_json::from_str(&value).ok()))
}

pub fn record_last_history_cleanup(data_root: &Path, deleted_snapshots: i64, freed_bytes: i64) -> Result<(), String> {
    save_last_history_cleanup(data_root, &LastHistoryCleanupView {
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        deleted_snapshots,
        freed_bytes,
    })
}

pub fn save_last_history_cleanup(data_root: &Path, value: &LastHistoryCleanupView) -> Result<(), String> {
    let conn = open_db(data_root)?;
    conn.execute("INSERT INTO settings(key,value) VALUES('last_history_cleanup',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![serde_json::to_string(value).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
    Ok(())
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3GcSettingsView {
    pub gc_retention_days: i64,
    pub gc_interval_hours: i64,
    pub trash_auto_purge_days: i64,
}

impl Default for S3GcSettingsView {
    fn default() -> Self { Self { gc_retention_days: 7, gc_interval_hours: 24, trash_auto_purge_days: 90 } }
}

pub fn get_s3_gc_settings(data_root: &Path) -> Result<S3GcSettingsView, String> {
    read_json_setting(data_root, "s3_gc_settings")
}

pub fn save_s3_gc_settings(data_root: &Path, value: &S3GcSettingsView) -> Result<(), String> {
    write_json_setting(data_root, "s3_gc_settings", value)
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsView {
    pub auto_check: bool,
    pub check_interval_hours: i64,
    pub auto_download: bool,
    pub ignored_version: String,
}

impl Default for UpdateSettingsView {
    fn default() -> Self { Self { auto_check: true, check_interval_hours: 24, auto_download: true, ignored_version: String::new() } }
}

pub fn get_update_settings(data_root: &Path) -> Result<UpdateSettingsView, String> {
    read_json_setting(data_root, "update_settings")
}

pub fn save_update_settings(data_root: &Path, value: &UpdateSettingsView) -> Result<(), String> {
    write_json_setting(data_root, "update_settings", value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    #[test]
    fn s3_secret_and_sync_settings_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        Store::open(temp.path()).unwrap();
        ensure_machine_key(temp.path()).unwrap();
        let s3 = DesktopS3Settings {
            endpoint: "https://s3.example.com".to_string(),
            region: "cn-north-1".to_string(),
            bucket: "bucket".to_string(),
            prefix: "p".to_string(),
            access_key_id: "ak".to_string(),
            secret_access_key: "sk".to_string(),
            force_path_style: true,
        };
        save_s3_settings(temp.path(), &s3).unwrap();
        let raw: String = Connection::open(workspace_root(temp.path()).join("metadata.sqlite3"))
            .unwrap()
            .query_row("SELECT value FROM settings WHERE key='s3_settings'", [], |row| row.get(0))
            .unwrap();
        assert!(!raw.contains("\"sk\""));
        let sync = SyncSettingsView { enabled: true, auto_mode: "interval".to_string(), auto_interval_minutes: 15, defer_assets: true };
        assert_eq!(save_sync_settings(temp.path(), &sync).unwrap().auto_interval_minutes, 15);
        assert_eq!(get_sync_settings(temp.path()).unwrap().auto_mode, "interval");
    }
}
