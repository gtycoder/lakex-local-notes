use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const PREFIX: &str = "LLN1.";
const SEED: &str = "lakex-local-notes.s3-config-transfer.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3TransferPayload {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
}

fn key() -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(SEED.as_bytes());
    hasher.finalize().into()
}

pub fn encode_s3_transfer(payload: &S3TransferPayload) -> Result<String, String> {
    let outer = serde_json::json!({
        "app": "lakex-local-notes", "kind": "s3-config", "v": 1,
        "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "endpoint": payload.endpoint, "region": payload.region, "bucket": payload.bucket, "prefix": payload.prefix,
        "accessKeyId": payload.access_key_id, "secretAccessKey": payload.secret_access_key, "forcePathStyle": payload.force_path_style
    });
    let plain = serde_json::to_vec(&outer).map_err(|error| error.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    getrandom::getrandom(&mut nonce_bytes).map_err(|error| error.to_string())?;
    let cipher = Aes256Gcm::new_from_slice(&key()).map_err(|error| error.to_string())?;
    let encrypted = cipher.encrypt(Nonce::from_slice(&nonce_bytes), plain.as_slice()).map_err(|error| error.to_string())?;
    let mut blob = nonce_bytes.to_vec();
    blob.extend_from_slice(&encrypted);
    Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(blob)))
}

pub fn decode_s3_transfer(code: &str) -> Result<S3TransferPayload, String> {
    let body = code.trim().strip_prefix(PREFIX).ok_or_else(|| "不是有效的 S3 迁移码".to_string())?;
    let blob = URL_SAFE_NO_PAD.decode(body).map_err(|_| "S3 迁移码损坏".to_string())?;
    if blob.len() < 28 { return Err("S3 迁移码损坏".to_string()); }
    let (nonce_bytes, encrypted) = blob.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(&key()).map_err(|error| error.to_string())?;
    let plain = cipher.decrypt(Nonce::from_slice(nonce_bytes), encrypted).map_err(|_| "S3 迁移码无法解密".to_string())?;
    let value: serde_json::Value = serde_json::from_slice(&plain).map_err(|error| error.to_string())?;
    if value.get("app").and_then(serde_json::Value::as_str) != Some("lakex-local-notes") || value.get("kind").and_then(serde_json::Value::as_str) != Some("s3-config") {
        return Err("不是 LakexLocalNote 的 S3 迁移码".to_string());
    }
    Ok(S3TransferPayload {
        endpoint: value.get("endpoint").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        region: value.get("region").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        bucket: value.get("bucket").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        prefix: value.get("prefix").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        access_key_id: value.get("accessKeyId").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        secret_access_key: value.get("secretAccessKey").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        force_path_style: value.get("forcePathStyle").and_then(serde_json::Value::as_bool).unwrap_or(false),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips_config_code() {
        let payload = S3TransferPayload { endpoint: "https://s3.example.com".into(), region: "cn-north-1".into(), bucket: "bucket".into(), prefix: "lakes".into(), access_key_id: "AK".into(), secret_access_key: "SK".into(), force_path_style: true };
        let code = encode_s3_transfer(&payload).unwrap();
        assert!(code.starts_with(PREFIX));
        let decoded = decode_s3_transfer(&code).unwrap();
        assert_eq!(decoded.bucket, "bucket");
        assert_eq!(decoded.secret_access_key, "SK");
        assert!(decode_s3_transfer("LLN1.bad").is_err());
    }
}
