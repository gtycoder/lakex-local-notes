use std::{collections::HashMap, path::Path};

use serde::{Deserialize, Serialize};

use crate::secrets::SecretCipher;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderView {
    pub id: String,
    pub protocol: String,
    pub base_url: String,
    pub model: String,
    pub temperature: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsView {
    pub version: u32,
    pub active_provider_id: String,
    pub providers: Vec<AiProviderView>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProvider {
    base_url: Option<String>,
    model: Option<String>,
    temperature: Option<f64>,
    reasoning_effort: Option<String>,
    thinking: Option<String>,
    api_key_enc: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAiSettings {
    version: Option<u32>,
    active_provider_id: Option<String>,
    providers: HashMap<String, StoredProvider>,
}

struct ProviderDef {
    id: &'static str,
    base_url: &'static str,
    model: &'static str,
    temperature: f64,
    reasoning: Option<&'static str>,
    thinking: Option<&'static str>,
}

fn defs() -> Vec<ProviderDef> {
    vec![
        ProviderDef { id: "openai", base_url: "https://api.openai.com/v1", model: "gpt-4o-mini", temperature: 0.7, reasoning: None, thinking: None },
        ProviderDef { id: "deepseek", base_url: "https://api.deepseek.com/v1", model: "deepseek-flash", temperature: 0.7, reasoning: Some("high"), thinking: Some("enabled") },
        ProviderDef { id: "qwen", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", temperature: 0.7, reasoning: None, thinking: None },
        ProviderDef { id: "zhipu", base_url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3", temperature: 0.7, reasoning: None, thinking: None },
        ProviderDef { id: "mimo", base_url: "https://api.xiaomimimo.com/v1", model: "mimo-v2.6-pro", temperature: 0.7, reasoning: None, thinking: None },
        ProviderDef { id: "custom", base_url: "http://127.0.0.1:11434/v1", model: "", temperature: 0.7, reasoning: None, thinking: None },
    ]
}

fn load_stored(data_root: &Path) -> Result<StoredAiSettings, String> {
    let conn = rusqlite::Connection::open(data_root.join("workspace-default").join("metadata.sqlite3")).map_err(|error| error.to_string())?;
    let raw: Option<String> = conn.query_row("SELECT value FROM settings WHERE key='ai_settings'", [], |row| row.get(0)).ok();
    Ok(raw.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default())
}

fn save_stored(data_root: &Path, stored: &StoredAiSettings) -> Result<(), String> {
    let conn = rusqlite::Connection::open(data_root.join("workspace-default").join("metadata.sqlite3")).map_err(|error| error.to_string())?;
    conn.execute("INSERT INTO settings(key,value) VALUES('ai_settings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(stored).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
    Ok(())
}


#[derive(Debug, Clone)]
pub struct ActiveAiConfig {
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub temperature: f64,
    pub reasoning_effort: Option<String>,
    pub thinking: Option<String>,
}

pub fn active_ai_config(data_root: &Path) -> Result<Option<ActiveAiConfig>, String> {
    let stored = load_stored(data_root)?;
    let active = stored.active_provider_id.clone().unwrap_or_else(|| "openai".to_string());
    let def = defs().into_iter().find(|def| def.id == active).ok_or_else(|| "未知 AI 供应商".to_string())?;
    let saved = stored.providers.get(&active).cloned().unwrap_or_default();
    let secrets = SecretCipher::open(data_root)?;
    let api_key = saved.api_key_enc.as_deref().map(|value| secrets.decrypt(value)).unwrap_or_default();
    if api_key.is_empty() { return Ok(None); }
    Ok(Some(ActiveAiConfig {
        base_url: saved.base_url.unwrap_or_else(|| def.base_url.to_string()),
        model: saved.model.unwrap_or_else(|| def.model.to_string()),
        api_key,
        temperature: saved.temperature.unwrap_or(def.temperature),
        reasoning_effort: saved.reasoning_effort.or_else(|| def.reasoning.map(str::to_string)),
        thinking: saved.thinking.or_else(|| def.thinking.map(str::to_string)),
    }))
}

pub fn ai_settings_view(data_root: &Path) -> Result<AiSettingsView, String> {
    let stored = load_stored(data_root)?;
    let secrets = SecretCipher::open(data_root).ok();
    let providers = defs().into_iter().map(|def| {
        let saved = stored.providers.get(def.id).cloned().unwrap_or_default();
        AiProviderView {
            id: def.id.to_string(), protocol: "openai-compatible".to_string(),
            base_url: saved.base_url.unwrap_or_else(|| def.base_url.to_string()),
            model: saved.model.unwrap_or_else(|| def.model.to_string()),
            temperature: saved.temperature.unwrap_or(def.temperature),
            reasoning_effort: saved.reasoning_effort.or_else(|| def.reasoning.map(str::to_string)),
            thinking: saved.thinking.or_else(|| def.thinking.map(str::to_string)),
            has_api_key: saved.api_key_enc.as_deref().map(|value| secrets.as_ref().map(|boxed| !boxed.decrypt(value).is_empty()).unwrap_or(false)).unwrap_or(false),
        }
    }).collect();
    Ok(AiSettingsView { version: 1, active_provider_id: stored.active_provider_id.unwrap_or_else(|| "openai".to_string()), providers })
}

pub fn ai_save_settings(data_root: &Path, patch: &serde_json::Value) -> Result<AiSettingsView, String> {
    let mut stored = load_stored(data_root)?;
    if let Some(active) = patch.get("activeProviderId").and_then(serde_json::Value::as_str) { stored.active_provider_id = Some(active.to_string()); }
    let secrets = SecretCipher::open(data_root)?;
    if let Some(providers) = patch.get("providers").and_then(serde_json::Value::as_array) {
        for entry in providers {
            let Some(id) = entry.get("id").and_then(serde_json::Value::as_str) else { continue; };
            let target = stored.providers.entry(id.to_string()).or_default();
            if let Some(value) = entry.get("baseUrl").and_then(serde_json::Value::as_str) { target.base_url = Some(value.to_string()); }
            if let Some(value) = entry.get("model").and_then(serde_json::Value::as_str) { target.model = Some(value.to_string()); }
            if let Some(value) = entry.get("temperature").and_then(serde_json::Value::as_f64) { target.temperature = Some(value); }
            if let Some(value) = entry.get("reasoningEffort").and_then(serde_json::Value::as_str) { target.reasoning_effort = Some(value.to_string()); }
            if let Some(value) = entry.get("thinking").and_then(serde_json::Value::as_str) { target.thinking = Some(value.to_string()); }
            if entry.get("clearApiKey").and_then(serde_json::Value::as_bool) == Some(true) { target.api_key_enc = None; }
            if let Some(key) = entry.get("apiKey").and_then(serde_json::Value::as_str) { if !key.is_empty() { target.api_key_enc = Some(secrets.encrypt(key)?); } }
        }
    }
    save_stored(data_root, &stored)?;
    ai_settings_view(data_root)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    #[test]
    fn saves_key_without_exposing_it() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap(); drop(store);
        let patch = serde_json::json!({ "providers": [{ "id": "openai", "apiKey": "secret" }] });
        let view = ai_save_settings(temp.path(), &patch).unwrap();
        let openai = view.providers.iter().find(|provider| provider.id == "openai").unwrap();
        assert!(openai.has_api_key);
        let bytes = std::fs::read(temp.path().join("workspace-default/metadata.sqlite3")).unwrap();
        assert!(!bytes.windows(6).any(|window| window == b"secret"));
        let cleared = ai_save_settings(temp.path(), &serde_json::json!({ "providers": [{ "id": "openai", "clearApiKey": true }] })).unwrap();
        assert!(!cleared.providers.iter().find(|provider| provider.id == "openai").unwrap().has_api_key);
    }
}
