use std::{fs, path::Path};

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rusqlite::OptionalExtension;

const PREFIX: &str = "enc:v2:";

/// Desktop secret cipher: machine.key + AES-256-GCM, byte-compatible with electron/secretCipher.ts.
pub struct SecretCipher {
    key: [u8; 32],
}

impl SecretCipher {
    pub fn open(data_root: &Path) -> Result<Self, String> {
        let path = data_root.join("machine.key");
        // Brand-new data roots (and Android after portable import) may not have gone through
        // workspace initialization yet. Never rotate an existing key; only create when absent.
        if !path.exists() {
            crate::settings_store::ensure_machine_key(data_root)?;
        }
        let bytes = fs::read(&path).map_err(|error| format!("读取 machine.key 失败: {error}"))?;
        let key: [u8; 32] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| format!("machine.key 长度无效: {}", bytes.len()))?;
        Ok(Self { key })
    }

    pub fn decrypt(&self, value: &str) -> String {
        if !value.starts_with(PREFIX) {
            return String::new();
        }
        let Ok(blob) = B64.decode(&value[PREFIX.len()..]) else { return String::new(); };
        if blob.len() < 28 {
            return String::new();
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32-byte key");
        let nonce = Nonce::from_slice(&blob[..12]);
        let mut combined = Vec::with_capacity(blob.len() - 12);
        combined.extend_from_slice(&blob[28..]);
        combined.extend_from_slice(&blob[12..28]);
        cipher
            .decrypt(nonce, combined.as_slice())
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default()
    }

    pub fn encrypt(&self, value: &str) -> Result<String, String> {
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32-byte key");
        let nonce_bytes: [u8; 12] = rand_nonce();
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher.encrypt(nonce, value.as_bytes()).map_err(|error| error.to_string())?;
        if ciphertext.len() < 16 {
            return Err("AES-GCM 输出长度异常".to_string());
        }
        let (ct, tag) = ciphertext.split_at(ciphertext.len() - 16);
        let mut blob = Vec::with_capacity(12 + 16 + ct.len());
        blob.extend_from_slice(&nonce_bytes);
        blob.extend_from_slice(tag);
        blob.extend_from_slice(ct);
        Ok(format!("{PREFIX}{}", B64.encode(blob)))
    }
}

fn rand_nonce() -> [u8; 12] {
    use std::time::{SystemTime, UNIX_EPOCH};
    let seed = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let mut out = [0u8; 12];
    for (index, slot) in out.iter_mut().enumerate() {
        *slot = ((seed >> ((index % 16) * 8)) & 0xff) as u8 ^ (index as u8).wrapping_mul(37);
    }
    out
}


/// Decrypted desktop S3 settings, read from the existing settings table.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopS3Settings {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
}

pub fn load_s3_settings(data_root: &Path) -> Result<Option<DesktopS3Settings>, String> {
    let db_path = crate::paths::workspace_root(data_root).join("metadata.sqlite3");
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|error| error.to_string())?;
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key='s3_settings'", [], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    let Some(raw) = raw else { return Ok(None); };
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let cipher = SecretCipher::open(data_root).map_err(|error| error.to_string())?;
    let text = |key: &str| value.get(key).and_then(serde_json::Value::as_str).unwrap_or("").to_string();
    let secret = cipher.decrypt(&text("secretAccessKey"));
    if text("endpoint").is_empty() || text("bucket").is_empty() || text("accessKeyId").is_empty() || secret.is_empty() {
        return Ok(None);
    }
    Ok(Some(DesktopS3Settings {
        endpoint: text("endpoint"),
        region: text("region"),
        bucket: text("bucket"),
        prefix: text("prefix"),
        access_key_id: text("accessKeyId"),
        secret_access_key: secret,
        force_path_style: value.get("forcePathStyle").and_then(serde_json::Value::as_bool).unwrap_or(false),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_machine_key_is_created_lazily() {
        let temp = tempfile::tempdir().unwrap();
        let cipher = SecretCipher::open(temp.path()).unwrap();
        assert!(temp.path().join("machine.key").exists());
        let encrypted = cipher.encrypt("fresh").unwrap();
        assert_eq!(cipher.decrypt(&encrypted), "fresh");
        // Existing key must never be rotated.
        let first = std::fs::read(temp.path().join("machine.key")).unwrap();
        let _second = SecretCipher::open(temp.path()).unwrap();
        assert_eq!(first, std::fs::read(temp.path().join("machine.key")).unwrap());
    }

    #[test]
    fn round_trip_and_prefix_rules() {
        let temp = tempfile::tempdir().unwrap();
        let key = [7u8; 32];
        std::fs::write(temp.path().join("machine.key"), key).unwrap();
        let cipher = SecretCipher::open(temp.path()).unwrap();
        let encrypted = cipher.encrypt("secret-value").unwrap();
        assert!(encrypted.starts_with("enc:v2:"));
        assert_eq!(cipher.decrypt(&encrypted), "secret-value");
        assert_eq!(cipher.decrypt("enc:v1:legacy"), "");
        assert_eq!(cipher.decrypt("plain"), "");
        // Cross-language vector generated by Node crypto (electron format: nonce|tag|ct).
        assert_eq!(
            cipher.decrypt("enc:v2:CQkJCQkJCQkJCQkJO878162bDo4rM2FRaEsLslTg5+bbhOwXwQ6+XQ=="),
            "secret-value"
        );
    }
}
