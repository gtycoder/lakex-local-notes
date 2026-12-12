use std::{
    fs,
    io::{BufRead, Cursor, Read},
    path::{Path, PathBuf},
    thread,
};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use image::{imageops::FilterType, ImageFormat};
mod backend;

use backend::Backend;
use lakex_core::{
    assets_dir, CreateNote, HistoryError, NoteDocument, NoteHistoryEntry, NotePaths,
    get_history_settings, get_sync_settings, hash_hex, lake_body_key, load_s3_settings,
    save_history_settings, save_s3_settings, save_sync_settings,
    CreateQuickNote, DesktopS3Settings, NoteSearchHit, QuickNoteDocument, QuickNoteImageMeta,
    QuickNoteListSummary, QuickNoteTag, QuickStore, QuickWriteStore, S3Config, S3Space, S3Store,
    SaveOutcome, SearchStore, StoreHistoryRead, StoreWritePlane, SyncSettingsView, TagLink,
    TreeNode, UpdateQuickNote, WorkspaceSnapshot, TARGET_KIND_NOTE,
};
#[cfg(desktop)]
use lakex_core::default_data_root;
use serde_json::{json, Value};
use tauri::{Emitter, Manager, State};
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

const ASSET_PORT: u16 = 19876;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagedQuickImage {
    id: String,
    filename: String,
    mime_type: String,
    width: Option<i64>,
    height: Option<i64>,
    size: i64,
    hash: String,
}

fn quick_staging_dir(state: &AppState, draft_id: &str) -> Result<PathBuf, String> {
    if draft_id.is_empty() || draft_id.contains("..") { return Err("非法草稿 id".to_string()); }
    Ok(state.backend.desktop_store()?.workspace_root().join("quick-notes").join("staging").join(draft_id))
}

fn safe_asset_filename(name: &str) -> String {
    let base = Path::new(name).file_name().and_then(|value| value.to_str()).unwrap_or("file");
    let cleaned: String = base.chars().map(|ch| if ch.is_control() || ch == '/' || ch == '\\' { '_' } else { ch }).collect();
    if cleaned.is_empty() { "file".to_string() } else { cleaned }
}

fn mime_for_name(name: &str) -> String {
    match Path::new(name).extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        "avif" => "image/avif", "bmp" => "image/bmp", "svg" => "image/svg+xml", "pdf" => "application/pdf",
        "txt" => "text/plain", "md" => "text/markdown", "json" => "application/json", "zip" => "application/zip",
        _ => "application/octet-stream",
    }.to_string()
}

fn stage_quick_note_asset(state: &AppState, draft_id: &str, filename: &str, bytes: &[u8]) -> Result<Value, String> {
    if bytes.is_empty() { return Err("文件为空".to_string()); }
    let filename = safe_asset_filename(filename);
    let dir = quick_staging_dir(state, draft_id)?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let hash = hash_hex(bytes);
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    let id = format!("s{millis}-{}", &hash[..12]);
    fs::write(dir.join(&id), bytes).map_err(|error| error.to_string())?;
    let meta = StagedQuickImage { id: id.clone(), filename: filename.clone(), mime_type: mime_for_name(&filename), width: None, height: None, size: bytes.len() as i64, hash };
    fs::write(dir.join(format!("{id}.json")), serde_json::to_vec(&meta).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    let url = format!("http://127.0.0.1:{}/quick-notes/staging/{}/{}", state.asset_port, draft_id, id);
    Ok(json!({ "id": id, "filename": filename, "mimeType": meta.mime_type, "width": null, "height": null, "size": meta.size, "hash": meta.hash, "url": url }))
}

fn promote_staged_images(state: &AppState, draft_id: Option<&str>, note_id: &str, ids: &[String], body: &mut String) -> Result<Vec<QuickNoteImageMeta>, String> {
    let Some(draft_id) = draft_id else { return Ok(Vec::new()); };
    if ids.is_empty() { return Ok(Vec::new()); }
    let root = state.backend.desktop_store()?.workspace_root();
    let staging = root.join("quick-notes").join("staging").join(draft_id);
    let assets = root.join("quick-notes").join("assets").join(note_id);
    fs::create_dir_all(&assets).map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for id in ids {
        if id.contains("..") { continue; }
        let meta_path = staging.join(format!("{id}.json"));
        let Some(meta) = fs::read(&meta_path).ok().and_then(|raw| serde_json::from_slice::<StagedQuickImage>(&raw).ok()) else { continue; };
        let source = staging.join(id);
        if !source.exists() { continue; }
        fs::copy(&source, assets.join(&meta.filename)).map_err(|error| error.to_string())?;
        let old_path = format!("/quick-notes/staging/{draft_id}/{id}");
        let new_path = format!("/quick-notes/{note_id}/{}", meta.filename);
        *body = body.replace(&old_path, &new_path);
        result.push(QuickNoteImageMeta { id: meta.id, filename: meta.filename, mime_type: meta.mime_type, width: meta.width, height: meta.height, size: meta.size, hash: meta.hash });
    }
    Ok(result)
}

fn existing_image_meta(value: &Value) -> Vec<QuickNoteImageMeta> {
    value.get("content").and_then(|content| content.get("images")).and_then(Value::as_array).map(|images| {
        images.iter().filter_map(|image| Some(QuickNoteImageMeta {
            id: image.get("id")?.as_str()?.to_string(),
            filename: image.get("filename")?.as_str()?.to_string(),
            mime_type: image.get("mimeType").and_then(Value::as_str).unwrap_or("application/octet-stream").to_string(),
            width: image.get("width").and_then(Value::as_i64),
            height: image.get("height").and_then(Value::as_i64),
            size: image.get("size").and_then(Value::as_i64).unwrap_or(0),
            hash: image.get("hash").and_then(Value::as_str).unwrap_or("").to_string(),
        })).collect()
    }).unwrap_or_default()
}


struct AppState {
    backend: Backend,
    asset_port: u16,
    quick_store: Option<QuickStore>,
    quick_write: Option<QuickWriteStore>,
    search_store: Option<SearchStore>,
    data_root: std::path::PathBuf,
    update_state: std::sync::Mutex<Value>,
    portable_last: std::sync::Mutex<Option<Value>>,
    sync_status: std::sync::Mutex<Value>,
    portable_import_file: std::sync::Mutex<Option<String>>,
    ai_processes: std::sync::Mutex<std::collections::HashMap<String, u32>>,
}

#[tauri::command]
fn bootstrap(state: State<'_, AppState>) -> Result<WorkspaceSnapshot, String> {
    state.backend.bootstrap().map_err(|error| error.to_string())
}

#[tauri::command]
fn list_tree_nodes(state: State<'_, AppState>) -> Result<Vec<TreeNode>, String> {
    state.backend.list_tree_nodes().map_err(|error| error.to_string())
}

#[tauri::command]
fn read_note(state: State<'_, AppState>, id: String) -> Result<NoteDocument, String> {
    state.backend.read_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn save_note(
    state: State<'_, AppState>,
    id: String,
    title: String,
    content: String,
    _caches: Option<Value>,
    base_hash: Option<String>,
) -> Result<SaveOutcome, String> {
    if let Ok(store) = state.backend.desktop_store() {
        if let Ok(previous) = store.read_note(&id) {
            let _ = store.create_history_snapshot(&id, Some(&previous.content), None);
        }
    }
    state
        .backend
        .save_note(&id, &title, &content, base_hash.as_deref())
}

#[tauri::command]
async fn s3_roundtrip(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let root_prefix = format!("{}/tauri-rust-poc-{stamp}", settings.prefix.trim_end_matches('/'));
    let store = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: root_prefix.clone(),
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let body = b"lakex-tauri-rust-s3-roundtrip".to_vec();
    store.put_lake_body("smoke", &hash_hex(&body), &body).await.map_err(|error| error.to_string())?;
    let image = b"not-an-image".to_vec();
    let image_hash = hash_hex(&image);
    store
        .put_object(&format!("assets/smoke/{image_hash}.bin"), &image)
        .await
        .map_err(|error| error.to_string())?;
    let index = serde_json::json!({ "v": 3, "space": "lake", "notes": [], "folders": [] });
    let index_bytes = serde_json::to_vec(&index).map_err(|error| error.to_string())?;
    let commit = hash_hex(&index_bytes);
    store.put_index(S3Space::Lake, &commit, &index_bytes).await.map_err(|error| error.to_string())?;
    let pointer = serde_json::json!({
        "v": 3,
        "epoch": "00000000-0000-4000-8000-000000000000",
        "generation": 1,
        "lake": { "commit": commit },
        "quickNotes": { "commit": commit },
        "createdAt": "2026-12-11T00:00:00.000Z",
    });
    store
        .put_json("meta/pointer.json", &pointer)
        .await
        .map_err(|error| error.to_string())?;
    let read = store.read_pointer().await.map_err(|error| error.to_string())?;
    let listed = store.list_prefix("").await.map_err(|error| error.to_string())?;
    let deleted = store.delete_prefix("").await.map_err(|error| error.to_string())?;
    Ok(json!({
        "root": root_prefix,
        "pointer": read,
        "listed": listed.len(),
        "deleted": deleted,
        "bodyBytes": body.len(),
        "bodyHash": hash_hex(&body),
        "imageHash": image_hash,
    }))
}

#[tauri::command]
async fn s3_probe(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置或密钥不可解密".to_string())?;
    let store = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let pointer = store.read_pointer().await.map_err(|error| error.to_string())?;
    let Some(pointer) = pointer else {
        return Ok(json!({ "configured": true, "empty": true }));
    };
    let lake = store
        .read_lake_index(&pointer.lake.commit)
        .await
        .map_err(|error| error.to_string())?;
    let quick = store
        .read_quick_notes_index(&pointer.quick_notes.commit)
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "configured": true,
        "empty": false,
        "epoch": pointer.epoch,
        "generation": pointer.generation,
        "lakeCommit": pointer.lake.commit,
        "quickCommit": pointer.quick_notes.commit,
        "lakeBytes": lake.as_ref().map(|object| object.bytes.len()),
        "quickBytes": quick.as_ref().map(|object| object.bytes.len()),
    }))
}

#[tauri::command]
fn search_notes(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<NoteSearchHit>, String> {
    state
        .search_store
        .as_ref()
        .ok_or_else(|| "搜索索引尚未就绪".to_string())?
        .search(&query, limit)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn reorder_tree_nodes(state: State<'_, AppState>, parent_id: Option<String>, ordered_ids: Vec<String>) -> Result<(), String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.reorder_tree_nodes(parent_id.as_deref(), &ordered_ids).map_err(|error| error.to_string())
}

#[tauri::command]
async fn sync_quick_note(app: tauri::AppHandle, state: State<'_, AppState>, _id: String) -> Result<Value, String> {
    let result = s3_sync(app.clone(), state, None).await?;
    Ok(json!({
        "status": "full-sync",
        "reason": "no-baseline",
        "result": {
            "uploaded": result["publish"]["notes"].as_u64().unwrap_or(0) + result["publish"]["quickNotes"].as_u64().unwrap_or(0),
            "downloaded": result["merge"]["notesInserted"].as_u64().unwrap_or(0) + result["merge"]["notesUpdated"].as_u64().unwrap_or(0),
            "conflicts": result["merge"]["conflicts"].as_u64().unwrap_or(0),
            "manifestId": result["generation"].to_string(),
            "completedAt": lakex_core::current_iso()
        }
    }))
}

#[tauri::command]
fn set_note_locked(state: State<'_, AppState>, id: String, locked: bool) -> Result<NoteDocument, String> {
    let store = state.backend.desktop_store()?;
    {
        let mut plane = store.write_plane().map_err(|error| error.to_string())?;
        plane.set_note_locked(&id, locked).map_err(|error| error.to_string())?;
    }
    store.read_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn read_note_caches(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let (markdown, plain) = store.read_note_caches(&id).map_err(|error| error.to_string())?;
    Ok(json!({ "markdown": markdown, "plain": plain }))
}

#[tauri::command]
fn update_note_caches(state: State<'_, AppState>, id: String, markdown: Option<String>, plain: Option<String>) -> Result<(), String> {
    let store = state.backend.desktop_store()?;
    store.update_note_caches(&id, markdown.as_deref(), plain.as_deref()).map_err(|error| error.to_string())
}

#[tauri::command]
fn ensure_note_caches(state: State<'_, AppState>, id: String, lake_content: Option<String>) -> Result<bool, String> {
    let store = state.backend.desktop_store()?;
    store.ensure_note_caches(&id, lake_content.as_deref()).map_err(|error| error.to_string())
}

#[tauri::command]
fn note_info(state: State<'_, AppState>, id: String) -> Result<lakex_core::NoteInfoView, String> {
    let store = state.backend.desktop_store()?;
    lakex_core::note_info(store, &id).map_err(|error| error.to_string())
}

#[tauri::command]
fn rebuild_search_index(state: State<'_, AppState>) -> Result<usize, String> {
    let store = state.backend.desktop_store()?;
    store.rebuild_search_index().map_err(|error| error.to_string())
}

#[tauri::command]
async fn restore_missing_body_from_cloud(state: State<'_, AppState>, note_id: String) -> Result<Value, String> {
    let Some(settings) = load_s3_settings(&state.data_root)? else {
        return Ok(json!({ "ok": false, "reason": "no-cloud-config" }));
    };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    }).map_err(|error| error.to_string())?;
    let store = state.backend.desktop_store()?;
    let title = store.read_note(&note_id).ok().map(|note| note.summary.title).unwrap_or_default();
    match lakex_core::restore_note_body_from_cloud(store, &s3, &note_id).await {
        Ok(true) => Ok(json!({ "ok": true, "title": title })),
        Ok(false) => Ok(json!({ "ok": false, "reason": "not-in-cloud" })),
        Err(error) => Ok(json!({ "ok": false, "reason": "object-missing", "message": error.to_string() })),
    }
}


fn open_native_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(path).status();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd").args(["/C", "start", "", &path.to_string_lossy()]).status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(path).status();
    status.map_err(|error| error.to_string()).and_then(|status| if status.success() { Ok(()) } else { Err("系统打开失败".to_string()) })
}

fn reveal_native_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").args(["-R", &path.to_string_lossy()]).status();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("explorer").arg(format!("/select,{}", path.display())).status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(path.parent().unwrap_or(path)).status();
    status.map_err(|error| error.to_string()).and_then(|status| if status.success() { Ok(()) } else { Err("系统定位失败".to_string()) })
}


fn strip_html_to_text(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => { in_tag = false; out.push(' '); }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"")
}

fn export_html(title: &str, body: &str) -> String {
    format!("<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body><h1>{title}</h1>{body}</body></html>")
}

fn export_markdown(title: &str, body: &str) -> String {
    let text = strip_html_to_text(body);
    let mut out = format!("# {title}\n\n");
    for line in text.lines() {
        let line = line.trim();
        if !line.is_empty() { out.push_str(line); out.push_str("\n\n"); }
    }
    out
}

fn safe_export_name(title: &str) -> String {
    let cleaned: String = title.chars().map(|ch| if ch.is_control() || "/\\:*?\"<>|".contains(ch) { '_' } else { ch }).collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() { "untitled".to_string() } else { cleaned.chars().take(80).collect() }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchNotesRequest {
    action: String,
    ids: Vec<String>,
    space: Option<String>,
    parent_id: Option<String>,
    tag_ids: Option<Vec<String>>,
}

fn s3_transfer_summary(payload: &lakex_core::S3TransferPayload) -> Value {
    let key = payload.access_key_id.trim();
    let masked = if key.len() < 12 { "已设置".to_string() } else { format!("{}…{}", &key[..4], &key[key.len()-4..]) };
    json!({ "endpoint": payload.endpoint, "region": payload.region, "bucket": payload.bucket, "prefix": payload.prefix, "accessKeyMasked": masked, "forcePathStyle": payload.force_path_style })
}

fn apply_s3_transfer(state: &AppState, payload: lakex_core::S3TransferPayload) -> Result<Value, String> {
    if payload.secret_access_key.trim().is_empty() { return Err("迁移码缺少 Secret Key".to_string()); }
    let settings = lakex_core::DesktopS3Settings {
        endpoint: payload.endpoint.clone(), region: payload.region.clone(), bucket: payload.bucket.clone(), prefix: payload.prefix.clone(),
        access_key_id: payload.access_key_id.clone(), secret_access_key: payload.secret_access_key.clone(), force_path_style: payload.force_path_style,
    };
    lakex_core::save_s3_settings(&state.data_root, &settings)?;
    Ok(s3_transfer_summary(&payload))
}

#[tauri::command]
fn export_s3_config_file(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "尚未配置 S3".to_string())?;
    if settings.secret_access_key.trim().is_empty() { return Err("S3 配置缺少 Secret Key".to_string()); }
    let payload = lakex_core::S3TransferPayload { endpoint: settings.endpoint, region: settings.region, bucket: settings.bucket, prefix: settings.prefix, access_key_id: settings.access_key_id, secret_access_key: settings.secret_access_key, force_path_style: settings.force_path_style };
    let code = lakex_core::encode_s3_transfer(&payload)?;
    let dir = state.data_root.join("exports"); fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join("s3-config.lln.txt"); fs::write(&path, code).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
fn import_s3_config_file(state: State<'_, AppState>) -> Result<Value, String> {
    let path = state.data_root.join("exports").join("s3-config.lln.txt");
    let code = fs::read_to_string(&path).map_err(|_| "未找到导出的 S3 配置文件".to_string())?;
    let payload = lakex_core::decode_s3_transfer(&code)?;
    let summary = apply_s3_transfer(&state, payload)?;
    Ok(json!({ "ok": true, "summary": summary }))
}

#[tauri::command]
fn import_s3_config(state: State<'_, AppState>, code: String) -> Result<Value, String> {
    let payload = lakex_core::decode_s3_transfer(&code)?;
    let summary = apply_s3_transfer(&state, payload)?;
    Ok(json!({ "summary": summary }))
}


#[tauri::command]
async fn s3_probe_target(state: State<'_, AppState>) -> Result<Value, String> {
    let Some(settings) = load_s3_settings(&state.data_root)? else {
        return Ok(json!({ "kind": "empty", "hint": { "tone": "warn", "text": "尚未配置 S3" }, "error": "no-config" }));
    };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix.clone(),
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    }).map_err(|error| error.to_string())?;
    match s3.list_prefix("").await {
        Ok(objects) if objects.is_empty() => Ok(json!({ "kind": "empty", "hint": { "tone": "ok", "text": "前缀为空，可安全初始化" } })),
        Ok(objects) => {
            let ours = objects.iter().any(|object| object.key.ends_with("meta/pointer.json"));
            if ours { Ok(json!({ "kind": "ours", "hint": { "tone": "ok", "text": "检测到 Lakex 同步数据" } })) }
            else { Ok(json!({ "kind": "foreign", "hint": { "tone": "danger", "text": "该前缀已有其他数据，请换一个前缀" } })) }
        }
        Err(error) => Ok(json!({ "kind": "foreign", "hint": null, "error": error.to_string() })),
    }
}

#[tauri::command]
async fn run_s3_deep_cleanup(state: State<'_, AppState>, dry_run: bool, ignore_retention: Option<bool>) -> Result<lakex_core::DeepCleanupResultView, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    }).map_err(|error| error.to_string())?;
    let gc = lakex_core::get_s3_gc_settings(&state.data_root)?;
    lakex_core::run_deep_cleanup(&s3, gc.gc_retention_days, ignore_retention.unwrap_or(false), dry_run).await.map_err(|error| error.to_string())
}

#[tauri::command]
fn safe_mode_state(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(json!({ "active": false, "logPath": state.data_root.join("logs").join("lakex-local-notes.log").to_string_lossy(), "dataDir": state.data_root.to_string_lossy() }))
}

#[tauri::command]
fn copy_safe_mode_diagnostics(state: State<'_, AppState>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let notes: i64 = conn.query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL", [], |row| row.get(0)).unwrap_or(0);
    let tree: i64 = conn.query_row("SELECT COUNT(*) FROM tree_nodes", [], |row| row.get(0)).unwrap_or(0);
    let text = format!(
        "LakexLocalNote {}\nversion: {}\ndata: {}\nlog: {}\nnotes: {notes}\ntree_nodes: {tree}\n",
        env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"), state.data_root.display(),
        state.data_root.join("logs").join("lakex-local-notes.log").display()
    );
    Ok(json!({ "ok": true, "text": text }))
}

#[tauri::command]
fn get_sync_status(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(state.sync_status.lock().map_err(|error| error.to_string())?.clone())
}

#[tauri::command]
fn sync_pending_summary(state: State<'_, AppState>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let documents: i64 = conn.query_row("SELECT COUNT(*) FROM notes WHERE is_dirty=1 AND deleted_at IS NULL", [], |row| row.get(0)).unwrap_or(0);
    let folders: i64 = conn.query_row("SELECT COUNT(*) FROM tree_nodes WHERE is_dirty=1 AND node_type != 'note' AND deleted_at IS NULL", [], |row| row.get(0)).unwrap_or(0);
    drop(conn);
    let quick_notes = state.quick_store.as_ref().and_then(|quick| quick.pending_count().ok()).unwrap_or(0);
    let total = documents + folders + quick_notes;
    Ok(json!({
        "documents": documents,
        "folders": folders,
        "resources": 0,
        "quickNotes": quick_notes,
        "tags": 0,
        "total": total,
        "generatedAt": lakex_core::current_iso()
    }))
}

#[tauri::command]
fn get_trash_reminder(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let days = lakex_core::get_s3_gc_settings(&state.data_root)?.trash_auto_purge_days.max(1);
    let threshold = days.saturating_sub(10).max(1) as f64;
    let mut stmt = conn.prepare("SELECT id,title,trashed_at FROM tree_nodes WHERE trashed_at IS NOT NULL AND is_purged=0 AND julianday(trashed_at) < julianday('now') - ?1 ORDER BY trashed_at ASC LIMIT 100").map_err(|error| error.to_string())?;
    let rows = stmt.query_map([threshold], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))).map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for row in rows { let (id, title, deleted_at) = row.map_err(|error| error.to_string())?; result.push(json!({ "id": id, "title": title, "deletedAt": deleted_at })); }
    Ok(result)
}

#[tauri::command]
fn restore_missing_quick_note_from_text(state: State<'_, AppState>, id: String) -> Result<QuickNoteDocument, String> {
    let reader = state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?;
    let doc = reader.read_quick_note(&id).map_err(|error| error.to_string())?;
    if !doc.body_missing { return Ok(doc); }
    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
    writer.update_quick_note(&id, &lakex_core::UpdateQuickNote {
        text: &doc.preview_text,
        body: None,
        images: &[],
        tag_ids: None,
    }).map_err(|error| error.to_string())?;
    reader.read_quick_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn scan_rebuild_candidates(state: State<'_, AppState>) -> Result<lakex_core::RebuildScanView, String> {
    lakex_core::scan_rebuild_candidates(state.backend.desktop_store()?).map_err(|error| error.to_string())
}

#[tauri::command]
fn rebuild_orphan_notes(state: State<'_, AppState>, ids: Vec<String>) -> Result<lakex_core::RebuildResultView, String> {
    lakex_core::rebuild_orphan_notes(state.backend.desktop_store()?, &ids).map_err(|error| error.to_string())
}

#[tauri::command]
fn download_remote_resource(state: State<'_, AppState>, url: String, note_id: String, _limits: Option<Value>) -> Result<Value, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") { return Err("只支持 http(s) 图片".to_string()); }
    if note_id.contains('/') || note_id.contains("..") { return Err("非法文档 id".to_string()); }
    let root = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let dir = assets_dir(&root, &note_id);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let url_path = url.split(['?', '#']).next().unwrap_or(&url);
    let raw_name = url_path.rsplit('/').next().filter(|value| !value.is_empty()).unwrap_or("download");
    let mut filename = safe_asset_filename(raw_name);
    if Path::new(&filename).extension().is_none() { filename.push_str(".bin"); }
    let mut counter = 1;
    while dir.join(&filename).exists() {
        let path = Path::new(&filename);
        let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("asset");
        let ext = path.extension().and_then(|value| value.to_str()).unwrap_or("");
        filename = if ext.is_empty() { format!("{stem}-{counter}") } else { format!("{stem}-{counter}.{ext}") };
        counter += 1;
    }
    let temp = state.data_root.join("downloads").join(format!("{}-{}", std::process::id(), filename));
    fs::create_dir_all(temp.parent().unwrap_or(Path::new("."))).map_err(|error| error.to_string())?;
    let status = std::process::Command::new("curl").args(["-fsSL", "--max-time", "30", "--retry", "2", "-o", &temp.to_string_lossy(), &url]).status().map_err(|error| error.to_string())?;
    if !status.success() { let _ = fs::remove_file(&temp); return Err("下载失败".to_string()); }
    fs::copy(&temp, dir.join(&filename)).map_err(|error| error.to_string())?;
    let _ = fs::remove_file(&temp);
    let size = fs::metadata(dir.join(&filename)).map(|meta| meta.len()).unwrap_or(0);
    let mime = mime_for_name(&filename);
    Ok(json!({ "url": format!("http://127.0.0.1:{}/{note_id}/{filename}", state.asset_port), "resourceRef": format!("/{note_id}/{filename}"), "filename": filename, "mimeType": mime, "size": size }))
}

fn board_materials_dir(state: &AppState) -> PathBuf { state.data_root.join("materials") }

fn safe_board_filename(name: &str) -> String {
    let cleaned: String = name.chars().map(|ch| if ch.is_control() || "/\\:*?\"<>|".contains(ch) { '_' } else { ch }).collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() { "素材".to_string() } else { cleaned.chars().take(60).collect() }
}

#[tauri::command]
fn write_batch_export_file(_state: State<'_, AppState>, payload: Value) -> Result<Value, String> {
    let dir = payload.get("dirPath").and_then(Value::as_str).ok_or_else(|| "缺少导出目录".to_string())?;
    let ext = payload.get("ext").and_then(Value::as_str).unwrap_or("png");
    if ext != "png" && ext != "svg" { return Err("只支持 png/svg".to_string()); }
    let bytes: Vec<u8> = payload.get("bytes").and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_u64).map(|value| value as u8).collect()).unwrap_or_default();
    if bytes.is_empty() { return Err("内容为空".to_string()); }
    let dir = PathBuf::from(dir);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let name = safe_export_name(payload.get("fileName").and_then(Value::as_str).unwrap_or("export"));
    let mut filename = format!("{name}.{ext}");
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{name} ({counter}).{ext}"); counter += 1; }
    let path = dir.join(&filename);
    fs::write(&path, &bytes).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

fn ink_page_svg(svg: &mut String, page: &Value, offset_y: f64, workspace_root: &Path) -> (usize, f64) {
    let width = page.get("width").and_then(Value::as_f64).unwrap_or(800.0);
    let height = page.get("height").and_then(Value::as_f64).unwrap_or(1000.0);
    let background = page.get("background").and_then(|value| value.get("color")).and_then(Value::as_str).unwrap_or("#ffffff");
    svg.push_str(&format!("<g transform=\"translate(0,{})\"><rect x=\"0\" y=\"0\" width=\"{}\" height=\"{}\" fill=\"{}\"/>", offset_y, width, height, xml_escape(background)));
    let mut images = 0usize;
    if let Some(background_image) = page.get("backgroundImage") {
        if let Some(url) = background_image.get("url").and_then(Value::as_str) {
            if !url.is_empty() {
                images += 1;
                let href = ink_image_data_url(url, workspace_root).unwrap_or_else(|| url.to_string());
                let fit = background_image.get("fit").and_then(Value::as_str).unwrap_or("contain");
                let preserve = match fit { "cover" => "xMidYMid slice", "stretch" => "none", _ => "xMidYMid meet" };
                let opacity = background_image.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
                svg.push_str(&format!("<image href=\"{}\" x=\"0\" y=\"0\" width=\"{}\" height=\"{}\" preserveAspectRatio=\"{}\" opacity=\"{}\"/>", xml_escape(&href), width, height, preserve, opacity));
            }
        }
    }
    if let Some(items) = page.get("images").and_then(Value::as_array) {
        for image in items {
            let url = image.get("url").and_then(Value::as_str).unwrap_or("");
            if url.is_empty() { continue; }
            images += 1;
            let href = ink_image_data_url(url, workspace_root).unwrap_or_else(|| url.to_string());
            let x = image.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = image.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let w = image.get("width").and_then(Value::as_f64).unwrap_or(0.0);
            let h = image.get("height").and_then(Value::as_f64).unwrap_or(0.0);
            let rotation = image.get("rotation").and_then(Value::as_f64).unwrap_or(0.0);
            let transform = if rotation == 0.0 { String::new() } else { format!(" transform=\"rotate({} {} {})\"", rotation, x + w / 2.0, y + h / 2.0) };
            svg.push_str(&format!("<image href=\"{}\" x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"{}/>", xml_escape(&href), x, y, w, h, transform));
        }
    }
    if let Some(texts) = page.get("texts").and_then(Value::as_array) {
        for text in texts {
            svg.push_str(&format!("<text x=\"{}\" y=\"{}\" font-size=\"{}\" fill=\"{}\">{}</text>", text.get("x").and_then(Value::as_f64).unwrap_or(0.0), text.get("y").and_then(Value::as_f64).unwrap_or(0.0), text.get("fontSize").and_then(Value::as_f64).unwrap_or(16.0), xml_escape(text.get("color").and_then(Value::as_str).unwrap_or("#111111")), xml_escape(text.get("text").and_then(Value::as_str).unwrap_or(""))));
        }
    }
    if let Some(strokes) = page.get("strokes").and_then(Value::as_array) {
        for stroke in strokes {
            let points = stroke.get("points").and_then(Value::as_array).cloned().unwrap_or_default();
            if points.len() < 2 { continue; }
            let mut path = String::new();
            for (index, point) in points.iter().enumerate() {
                let x = point.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = point.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                if index == 0 { path.push_str(&format!("M {x} {y}")); } else { path.push_str(&format!(" L {x} {y}")); }
            }
            svg.push_str(&format!("<path d=\"{}\" fill=\"none\" stroke=\"{}\" stroke-width=\"{}\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>", path, xml_escape(stroke.get("color").and_then(Value::as_str).unwrap_or("#111111")), stroke.get("width").and_then(Value::as_f64).unwrap_or(2.0)));
        }
    }
    svg.push_str("</g>");
    (images, height)
}

fn ink_image_data_url(url: &str, workspace_root: &Path) -> Option<String> {
    let raw = url.trim();
    let path = if let Some(rest) = raw.strip_prefix("lake-asset://") {
        rest
    } else {
        let rest = raw.strip_prefix("http://").or_else(|| raw.strip_prefix("https://"))?;
        rest.split_once('/')?.1
    };
    let path = path.split(['?', '#']).next()?;
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.len() < 2 || parts[0] == "quick-notes" { return None; }
    let note_id = parts[0];
    let filename = parts[1];
    if filename.contains("..") { return None; }
    let file = assets_dir(workspace_root, note_id).join(filename);
    let bytes = fs::read(file).ok()?;
    if bytes.is_empty() || bytes.len() > 20 * 1024 * 1024 { return None; }
    let mime = mime_for_name(filename);
    if !mime.starts_with("image/") { return None; }
    Some(format!("data:{mime};base64,{}", B64.encode(bytes)))
}

fn build_ink_svg(note: &lakex_core::NoteDocument, page_ids: &[String], workspace_root: &Path) -> Result<Value, String> {
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let pages = body.get("pages").and_then(Value::as_array).ok_or_else(|| "手写板没有页面".to_string())?;
    let selected: Vec<&Value> = if page_ids.is_empty() { pages.iter().collect() } else { pages.iter().filter(|page| page.get("id").and_then(Value::as_str).map(|id| page_ids.iter().any(|value| value == id)).unwrap_or(false)).collect() };
    if selected.is_empty() { return Err("没有可导出的页面".to_string()); }
    let width = selected.iter().filter_map(|page| page.get("width").and_then(Value::as_f64)).fold(0.0, f64::max);
    let mut height = 0.0; let mut images = 0usize;
    let mut svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"0\" viewBox=\"0 0 {width} 0\">");
    let mut content = String::new();
    for page in &selected { let (count, page_height) = ink_page_svg(&mut content, page, height, workspace_root); images += count; height += page_height; }
    svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\">{content}</svg>");
    Ok(json!({ "svg": svg, "width": width, "height": height, "title": note.summary.title, "imageCount": images, "skipped": 0 }))
}

#[tauri::command]
fn read_ink_page_svg(state: State<'_, AppState>, id: String, page_ids: Vec<String>) -> Result<Value, String> {
    let note = state.backend.desktop_store()?.read_note(&id).map_err(|error| error.to_string())?;
    build_ink_svg(&note, &page_ids, state.backend.desktop_store()?.workspace_root())
}

#[tauri::command]
fn export_ink_page_svg(state: State<'_, AppState>, id: String, page_ids: Vec<String>, base_dir: Option<String>) -> Result<Value, String> {
    let note = state.backend.desktop_store()?.read_note(&id).map_err(|error| error.to_string())?;
    let result = build_ink_svg(&note, &page_ids, state.backend.desktop_store()?.workspace_root())?;
    let svg = result.get("svg").and_then(Value::as_str).unwrap_or("");
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}.svg", safe_export_name(&note.summary.title));
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{}-{counter}.svg", safe_export_name(&note.summary.title)); counter += 1; }
    let path = dir.join(&filename);
    fs::write(&path, svg).map_err(|error| error.to_string())?;
    Ok(json!({ "exportPath": path.to_string_lossy(), "format": "svg", "size": svg.len(), "imageCount": result.get("imageCount").cloned().unwrap_or(json!(0)), "skipped": 0 }))
}

#[tauri::command]
fn read_import_image(file_path: String) -> Result<Value, String> {
    let path = PathBuf::from(&file_path);
    let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("image").to_string();
    let mime = mime_for_name(&name);
    if !mime.starts_with("image/") { return Err("不是图片文件".to_string()); }
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    if bytes.len() > 20 * 1024 * 1024 { return Err("图片超过 20MB".to_string()); }
    Ok(json!({ "bytes": bytes, "mimeType": mime, "filename": name }))
}

fn csv_cell(value: &Value) -> String {
    if let Some(text) = value.as_str() { return text.to_string(); }
    if let Some(number) = value.as_i64() { return number.to_string(); }
    if let Some(number) = value.as_f64() { return number.to_string(); }
    if value.is_null() { return String::new(); }
    value.to_string()
}

fn bitable_csv_string(note: &lakex_core::NoteDocument) -> Result<(String, String, usize), String> {
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let tables = body.get("tables").and_then(Value::as_array).ok_or_else(|| "多维表没有数据表".to_string())?;
    let table = tables.first().ok_or_else(|| "多维表没有数据表".to_string())?;
    let table_name = table.get("name").and_then(Value::as_str).unwrap_or("数据表").to_string();
    let fields = table.get("fields").and_then(Value::as_array).cloned().unwrap_or_default();
    let records = table.get("records").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut csv = String::from("\u{feff}");
    let headers: Vec<String> = fields.iter().map(|field| field.get("name").and_then(Value::as_str).unwrap_or("").to_string()).collect();
    csv.push_str(&headers.iter().map(|value| if value.contains([',', '"', '\n', '\r']) { format!("\"{}\"", value.replace('"', "\"\"")) } else { value.clone() }).collect::<Vec<_>>().join(","));
    csv.push_str("\r\n");
    let mut rows = 0usize;
    for record in records {
        let values = record.get("values").and_then(Value::as_object);
        let mut cells = Vec::new();
        for field in &fields {
            let id = field.get("id").and_then(Value::as_str).unwrap_or("");
            let text = match values.and_then(|map| map.get(id)) {
                Some(Value::Array(items)) => items.iter().map(|item| item.get("name").or_else(|| item.get("text")).and_then(Value::as_str).unwrap_or("").to_string()).filter(|value| !value.is_empty()).collect::<Vec<_>>().join("; "),
                Some(Value::String(value)) => value.clone(),
                Some(Value::Number(value)) => value.to_string(),
                Some(Value::Bool(value)) => value.to_string(),
                Some(Value::Null) | None => String::new(),
                Some(value) => value.to_string(),
            };
            let escaped = if text.contains([',', '"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text };
            cells.push(escaped);
        }
        csv.push_str(&cells.join(",")); csv.push_str("\r\n"); rows += 1;
    }
    Ok((csv, table_name, rows))
}

fn write_bitable_csv(state: &AppState, note: &lakex_core::NoteDocument, base_dir: Option<String>) -> Result<Value, String> {
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let tables = body.get("tables").and_then(Value::as_array).ok_or_else(|| "多维表没有数据表".to_string())?;
    let table = tables.first().ok_or_else(|| "多维表没有数据表".to_string())?;
    let table_name = table.get("name").and_then(Value::as_str).unwrap_or("数据表").to_string();
    let fields = table.get("fields").and_then(Value::as_array).cloned().unwrap_or_default();
    let records = table.get("records").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut csv = String::from("\u{feff}");
    let headers: Vec<String> = fields.iter().map(|field| field.get("name").and_then(Value::as_str).unwrap_or("").to_string()).collect();
    csv.push_str(&headers.iter().map(|value| if value.contains([',', '"', '\n', '\r']) { format!("\"{}\"", value.replace('"', "\"\"")) } else { value.clone() }).collect::<Vec<_>>().join(","));
    csv.push_str("\r\n");
    let mut rows = 0usize;
    for record in records {
        let values = record.get("values").and_then(Value::as_object);
        let mut cells = Vec::new();
        for field in &fields {
            let id = field.get("id").and_then(Value::as_str).unwrap_or("");
            let text = match values.and_then(|map| map.get(id)) {
                Some(Value::Array(items)) => items.iter().map(|item| item.get("name").or_else(|| item.get("text")).and_then(Value::as_str).unwrap_or("").to_string()).filter(|value| !value.is_empty()).collect::<Vec<_>>().join("; "),
                Some(Value::String(value)) => value.clone(),
                Some(Value::Number(value)) => value.to_string(),
                Some(Value::Bool(value)) => value.to_string(),
                Some(Value::Null) | None => String::new(),
                Some(value) => value.to_string(),
            };
            let escaped = if text.contains([',', '"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text };
            cells.push(escaped);
        }
        csv.push_str(&cells.join(",")); csv.push_str("\r\n"); rows += 1;
    }
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}-{}.csv", safe_export_name(&note.summary.title), safe_export_name(&table_name));
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{}-{}-{counter}.csv", safe_export_name(&note.summary.title), safe_export_name(&table_name)); counter += 1; }
    let path = dir.join(&filename);
    fs::write(&path, csv.as_bytes()).map_err(|error| error.to_string())?;
    Ok(json!({ "exportPath": path.to_string_lossy(), "rowCount": rows, "size": csv.len(), "tableName": table_name }))
}

#[tauri::command]
fn export_bitable_csv(state: State<'_, AppState>, id: String, base_dir: Option<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    write_bitable_csv(&state, &note, base_dir)
}

fn xml_escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn column_name(mut index: usize) -> String {
    let mut name = String::new();
    loop {
        name.insert(0, (b'A' + (index % 26) as u8) as char);
        if index < 26 { break; }
        index = index / 26 - 1;
    }
    name
}

fn sheet_xml(sheet: &Value) -> String {
    let cell_data = sheet.get("cellData").and_then(Value::as_object);
    let mut max_row = 0usize; let mut max_col = 0usize;
    if let Some(rows) = cell_data {
        for (row_key, row_value) in rows {
            if let Ok(row) = row_key.parse::<usize>() { max_row = max_row.max(row + 1); }
            if let Some(cells) = row_value.as_object() { for col_key in cells.keys() { if let Ok(col) = col_key.parse::<usize>() { max_col = max_col.max(col + 1); } } }
        }
    }
    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>");
    for row in 0..max_row {
        xml.push_str(&format!("<row r=\"{}\">", row + 1));
        for col in 0..max_col {
            let value = cell_data.and_then(|map| map.get(&row.to_string())).and_then(|row_value| row_value.get(&col.to_string())).and_then(|cell| cell.get("v")).cloned().unwrap_or(Value::Null);
            if value.is_null() { continue; }
            let text = if let Some(text) = value.as_str() { text.to_string() } else { value.to_string() };
            xml.push_str(&format!("<c r=\"{}{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", column_name(col), row + 1, xml_escape(&text)));
        }
        xml.push_str("</row>");
    }
    xml.push_str("</sheetData></worksheet>");
    xml
}

#[tauri::command]
fn export_usheet_xlsx(state: State<'_, AppState>, id: String, base_dir: Option<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let workbook = body.get("workbook").unwrap_or(&body);
    let sheets = workbook.get("sheets").and_then(Value::as_object).ok_or_else(|| "表格没有工作表".to_string())?;
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}.xlsx", safe_export_name(&note.summary.title));
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{}-{counter}.xlsx", safe_export_name(&note.summary.title)); counter += 1; }
    let path = dir.join(&filename);
    let file = fs::File::create(&path).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default();
    let mut sheet_names: Vec<(String, String)> = Vec::new();
    for (id, sheet) in sheets { sheet_names.push((id.clone(), sheet.get("name").and_then(Value::as_str).unwrap_or(id).to_string())); }
    let mut content_types = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>");
    for index in 0..sheet_names.len() { content_types.push_str(&format!("<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>", index + 1)); }
    content_types.push_str("</Types>");
    zip.start_file("[Content_Types].xml", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, content_types.as_bytes()).map_err(|error| error.to_string())?;
    zip.start_file("_rels/.rels", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>").map_err(|error| error.to_string())?;
    let mut workbook_xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>");
    for (index, (_, name)) in sheet_names.iter().enumerate() { workbook_xml.push_str(&format!("<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>", xml_escape(name), index + 1, index + 1)); }
    workbook_xml.push_str("</sheets></workbook>");
    zip.start_file("xl/workbook.xml", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, workbook_xml.as_bytes()).map_err(|error| error.to_string())?;
    let mut rels = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">");
    for index in 0..sheet_names.len() { rels.push_str(&format!("<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>", index + 1, index + 1)); }
    rels.push_str("</Relationships>");
    zip.start_file("xl/_rels/workbook.xml.rels", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, rels.as_bytes()).map_err(|error| error.to_string())?;
    let mut rows = 0usize;
    for (index, (id, _)) in sheet_names.iter().enumerate() {
        let sheet = sheets.get(id).unwrap_or(&Value::Null);
        let xml = sheet_xml(sheet);
        rows += sheet.get("cellData").and_then(Value::as_object).map(|map| map.len()).unwrap_or(0);
        zip.start_file(format!("xl/worksheets/sheet{}.xml", index + 1), options).map_err(|error| error.to_string())?;
        std::io::Write::write_all(&mut zip, xml.as_bytes()).map_err(|error| error.to_string())?;
    }
    zip.finish().map_err(|error| error.to_string())?;
    let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    Ok(json!({ "exportPath": path.to_string_lossy(), "rowCount": rows, "sheetCount": sheet_names.len(), "imageCount": 0, "skipped": 0, "size": size }))
}

#[tauri::command]
fn export_bitable_zip(state: State<'_, AppState>, id: String, base_dir: Option<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    let (csv, table_name, rows) = bitable_csv_string(&note)?;
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}-{}.zip", safe_export_name(&note.summary.title), safe_export_name(&table_name));
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{}-{}-{counter}.zip", safe_export_name(&note.summary.title), safe_export_name(&table_name)); counter += 1; }
    let path = dir.join(&filename);
    let file = fs::File::create(&path).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    zip.start_file(format!("{}.csv", safe_export_name(&table_name)), zip::write::SimpleFileOptions::default()).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, csv.as_bytes()).map_err(|error| error.to_string())?;
    let mut files = 0usize; let mut skipped = 0usize;
    if let Some(tables) = body.get("tables").and_then(Value::as_array) {
        if let Some(table) = tables.first() {
            let assets = assets_dir(store.workspace_root(), &id);
            if let Some(records) = table.get("records").and_then(Value::as_array) {
                for record in records {
                    let Some(values) = record.get("values").and_then(Value::as_object) else { continue; };
                    for value in values.values() {
                        let Some(items) = value.as_array() else { continue; };
                        for item in items {
                            let Some(file) = item.get("file").and_then(Value::as_str) else { continue; };
                            let source = assets.join(file);
                            if !source.exists() { skipped += 1; continue; }
                            zip.start_file(format!("assets/{file}"), zip::write::SimpleFileOptions::default()).map_err(|error| error.to_string())?;
                            std::io::copy(&mut fs::File::open(&source).map_err(|error| error.to_string())?, &mut zip).map_err(|error| error.to_string())?;
                            files += 1;
                        }
                    }
                }
            }
        }
    }
    zip.finish().map_err(|error| error.to_string())?;
    let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    Ok(json!({ "exportPath": path.to_string_lossy(), "rowCount": rows, "fileCount": files, "skipped": skipped, "size": size }))
}

#[tauri::command]
fn export_notes_batch(app: tauri::AppHandle, state: State<'_, AppState>, payload: Value) -> Result<Value, String> {
    let ids: Vec<String> = payload.get("ids").and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    if ids.is_empty() { return Ok(json!({ "ok": false, "results": [], "summary": { "total": 0, "done": 0, "failed": 0, "skipped": 0 }, "reason": "empty-ids" })); }
    if ids.len() > 500 { return Ok(json!({ "ok": false, "results": [], "summary": { "total": ids.len(), "done": 0, "failed": 0, "skipped": 0 }, "reason": "too-many" })); }
    let dir = match payload.get("dirPath").and_then(Value::as_str) {
        Some(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => {
            #[cfg(desktop)] {
                use tauri_plugin_dialog::DialogExt;
                match app.dialog().file().blocking_pick_folder().and_then(|path| path.into_path().ok()) {
                    Some(path) => path,
                    None => return Ok(json!({ "ok": false, "results": [], "summary": { "total": ids.len(), "done": 0, "failed": 0, "skipped": 0 }, "cancelled": true, "reason": "cancelled" })),
                }
            }
            #[cfg(mobile)] { let _ = &app; state.data_root.join("exports") }
        },
    };
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let board_images = payload.get("boardImages").and_then(Value::as_object);
    let notes: Vec<(String, Result<lakex_core::NoteDocument, String>)> = {
        let store = state.backend.desktop_store()?;
        ids.iter().map(|id| (id.clone(), store.read_note(id).map_err(|error| error.to_string()))).collect()
    };
    let mut results = Vec::new();
    let mut done = 0usize; let mut failed = 0usize; let mut skipped = 0usize;
    for (id, note_result) in &notes {
        let note = match note_result { Ok(note) => note, Err(reason) => { failed += 1; results.push(json!({ "id": id, "ok": false, "skipped": false, "reason": reason })); continue; } };
        let kind = note.summary.kind.as_deref().unwrap_or("doc");
        let outcome: Result<Value, String> = match kind {
            "usheet" => export_table_csv(state.clone(), id.clone(), Some(dir.to_string_lossy().to_string()), None),
            "bitable" => export_bitable_csv(state.clone(), id.clone(), Some(dir.to_string_lossy().to_string())),
            "board" => {
                if let Some(image) = board_images.and_then(|map| map.get(id)) {
                    let ext = image.get("format").and_then(Value::as_str).unwrap_or("png");
                    let bytes: Vec<u8> = image.get("bytes").and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_u64).map(|value| value as u8).collect()).unwrap_or_default();
                    let mut filename = format!("{}.{}", safe_export_name(&note.summary.title), ext);
                    let mut counter = 2;
                    while dir.join(&filename).exists() { filename = format!("{}-{counter}.{}", safe_export_name(&note.summary.title), ext); counter += 1; }
                    let path = dir.join(&filename);
                    fs::write(&path, &bytes).map_err(|error| error.to_string())?;
                    Ok(json!({ "id": id, "ok": true, "path": path.to_string_lossy(), "format": "png" }))
                } else { Err("skipped:board-image-missing".to_string()) }
            }
            "ink" => Err("skipped:ink".to_string()),
            _ => export_note(state.clone(), id.clone(), "markdown".to_string(), Some(dir.to_string_lossy().to_string())),
        };
        match outcome {
            Ok(value) => { done += 1; let path = value.get("exportPath").or_else(|| value.get("path")).cloned().unwrap_or(Value::Null); results.push(json!({ "id": id, "ok": true, "path": path, "format": if kind == "doc" { "markdown" } else if kind == "usheet" || kind == "bitable" { "csv" } else { "png" } })); }
            Err(reason) if reason.starts_with("skipped:") => { skipped += 1; results.push(json!({ "id": id, "ok": false, "skipped": true, "reason": reason.trim_start_matches("skipped:") })); }
            Err(reason) => { failed += 1; results.push(json!({ "id": id, "ok": false, "skipped": false, "reason": reason })); }
        }
    }
    Ok(json!({ "ok": failed == 0, "dirPath": dir.to_string_lossy(), "results": results, "summary": { "total": ids.len(), "done": done, "failed": failed, "skipped": skipped } }))
}

#[tauri::command]
fn export_table_csv(state: State<'_, AppState>, id: String, base_dir: Option<String>, sheet_id: Option<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    let kind = note.summary.kind.as_deref().unwrap_or("doc");
    if kind == "bitable" { return write_bitable_csv(&state, &note, base_dir); }
    if kind != "usheet" { return Err("该文档不是表格".to_string()); }
    let body: Value = serde_json::from_str(&note.content).map_err(|error| error.to_string())?;
    let workbook = body.get("workbook").unwrap_or(&body);
    let sheets = workbook.get("sheets").and_then(Value::as_object).ok_or_else(|| "表格没有工作表".to_string())?;
    let selected = sheet_id.as_deref().filter(|id| sheets.contains_key(*id)).or_else(|| workbook.get("sheetOrder").and_then(Value::as_array).and_then(|order| order.first()).and_then(Value::as_str)).ok_or_else(|| "找不到工作表".to_string())?;
    let sheet = sheets.get(selected).ok_or_else(|| "找不到工作表".to_string())?;
    let sheet_name = sheet.get("name").and_then(Value::as_str).unwrap_or(selected).to_string();
    let cell_data = sheet.get("cellData").and_then(Value::as_object).ok_or_else(|| "工作表没有单元格".to_string())?;
    let mut max_row = 0usize; let mut max_col = 0usize;
    for (row_key, row_value) in cell_data {
        let Some(row) = row_key.parse::<usize>().ok() else { continue; };
        max_row = max_row.max(row + 1);
        if let Some(cells) = row_value.as_object() { for col_key in cells.keys() { if let Ok(col) = col_key.parse::<usize>() { max_col = max_col.max(col + 1); } } }
    }
    let mut csv = String::from("\u{feff}");
    let mut rows = 0usize;
    for row in 0..max_row {
        let mut cells = Vec::new();
        let row_value = cell_data.get(&row.to_string());
        for col in 0..max_col {
            let text = row_value.and_then(|value| value.get(&col.to_string())).map(|cell| csv_cell(cell.get("v").unwrap_or(cell))).unwrap_or_default();
            let escaped = if text.contains([',', '"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text };
            cells.push(escaped);
        }
        while cells.last().map(|value| value.is_empty()).unwrap_or(false) { cells.pop(); }
        if !cells.is_empty() { rows += 1; }
        csv.push_str(&cells.join(",")); csv.push_str("\r\n");
    }
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}.csv", safe_export_name(&note.summary.title));
    let mut counter = 2;
    while dir.join(&filename).exists() { filename = format!("{}-{counter}.csv", safe_export_name(&note.summary.title)); counter += 1; }
    let path = dir.join(&filename);
    fs::write(&path, csv.as_bytes()).map_err(|error| error.to_string())?;
    Ok(json!({ "exportPath": path.to_string_lossy(), "rowCount": rows, "size": csv.len(), "sheetName": sheet_name }))
}

#[tauri::command]
fn pick_import_csv(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = app.dialog().file().add_filter("CSV", &["csv"]).blocking_pick_file().and_then(|path| path.into_path().ok()) else { return Ok(None); };
    let content = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    Ok(Some(json!({ "name": path.file_name().and_then(|value| value.to_str()).unwrap_or("import.csv"), "content": content })))
}

#[tauri::command]
fn pick_markdown_files(app: tauri::AppHandle) -> Result<Vec<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(paths) = app.dialog().file().add_filter("Markdown", &["md", "markdown"]).blocking_pick_files() else { return Ok(Vec::new()); };
    let mut result = Vec::new();
    for path in paths {
        let path = path.into_path().map_err(|error| error.to_string())?;
        let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("file.md").to_string();
        let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        let too_large = size > 20 * 1024 * 1024;
        let text = if too_large { None } else { fs::read(&path).ok().map(|bytes| String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string()) };
        result.push(json!({ "path": path.to_string_lossy(), "name": name, "relativePath": name, "size": size, "supported": true, "tooLarge": too_large, "text": text }));
    }
    Ok(result)
}

#[tauri::command]
fn pick_import_files(app: tauri::AppHandle, kind: Option<String>) -> Result<Vec<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let kind = kind.unwrap_or_else(|| "all".to_string());
    let extensions: &[&str] = match kind.as_str() { "markdown" => &["md", "markdown"], "csv" => &["csv"], "docx" => &["docx"], "xlsx" => &["xlsx", "csv"], _ => &["md", "markdown", "csv", "docx", "xlsx"] };
    let Some(paths) = app.dialog().file().add_filter("导入文件", extensions).blocking_pick_files() else { return Ok(Vec::new()); };
    let mut result = Vec::new();
    for path in paths {
        let path = path.into_path().map_err(|error| error.to_string())?;
        let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("file").to_string();
        let ext = Path::new(&name).extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
        let file_kind = match ext.as_str() { "md" | "markdown" => "markdown", "csv" => "csv", "docx" => "docx", "xlsx" => "xlsx", _ => "other" };
        let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        let too_large = size > 50 * 1024 * 1024;
        let markdown = if file_kind == "markdown" && !too_large { fs::read(&path).ok().map(|bytes| String::from_utf8_lossy(&bytes).to_string()) } else { None };
        result.push(json!({ "path": path.to_string_lossy(), "name": name, "relativePath": name, "size": size, "kind": file_kind, "supported": file_kind == "markdown" || file_kind == "csv", "tooLarge": too_large, "markdown": markdown }));
    }
    Ok(result)
}

#[tauri::command]
fn save_ink_page_png(state: State<'_, AppState>, base_dir: Option<String>, title: String, bytes: Vec<u8>) -> Result<Value, String> {
    if bytes.is_empty() { return Err("PNG 为空".to_string()); }
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let mut filename = format!("{}.png", safe_export_name(&title));
    let mut counter = 1;
    while dir.join(&filename).exists() { filename = format!("{}-{counter}.png", safe_export_name(&title)); counter += 1; }
    let path = dir.join(filename);
    fs::write(&path, &bytes).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
fn board_materials(state: State<'_, AppState>, request: Value) -> Result<Value, String> {
    let dir = board_materials_dir(&state);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    match request.get("op").and_then(Value::as_str).unwrap_or("list") {
        "list" => {
            let mut materials = Vec::new(); let mut skipped = Vec::new();
            if let Ok(entries) = fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Some(file) = entry.file_name().to_str().map(str::to_string) else { continue; };
                    if !file.to_ascii_lowercase().ends_with(".json") { continue; }
                    let Ok(bytes) = fs::read(&path) else { skipped.push(file); continue; };
                    match serde_json::from_slice::<Value>(&bytes) {
                        Ok(value) => materials.push(json!({
                            "id": file, "name": value.get("name").and_then(Value::as_str).unwrap_or_else(|| file.trim_end_matches(".json")),
                            "createdAt": value.get("createdAt").and_then(Value::as_i64).unwrap_or(0),
                            "elements": value.get("elements").cloned().unwrap_or_else(|| json!([])),
                            "width": value.get("width").cloned().unwrap_or(Value::Null), "height": value.get("height").cloned().unwrap_or(Value::Null)
                        })),
                        Err(_) => skipped.push(file),
                    }
                }
            }
            Ok(json!({ "dir": dir.to_string_lossy(), "materials": materials, "skipped": skipped }))
        }
        "save" => {
            let name = request.get("name").and_then(Value::as_str).unwrap_or("素材");
            let base = safe_board_filename(name);
            let mut file = format!("{base}.board.json");
            let mut counter = 1;
            while dir.join(&file).exists() { file = format!("{base}-{counter}.board.json"); counter += 1; }
            let created = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis() as i64).unwrap_or(0);
            let value = json!({ "name": name, "createdAt": created, "elements": request.get("elements").cloned().unwrap_or_else(|| json!([])), "width": request.get("width").cloned().unwrap_or(Value::Null), "height": request.get("height").cloned().unwrap_or(Value::Null) });
            fs::write(dir.join(&file), serde_json::to_vec_pretty(&value).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
            Ok(json!({ "dir": dir.to_string_lossy(), "file": file, "material": { "id": file, "name": name, "createdAt": created, "elements": value["elements"].clone(), "width": value["width"].clone(), "height": value["height"].clone() } }))
        }
        "delete" => {
            let file = request.get("file").and_then(Value::as_str).ok_or_else(|| "缺少 file".to_string())?;
            if file.contains('/') || file.contains("..") { return Err("非法文件名".to_string()); }
            fs::remove_file(dir.join(file)).map_err(|error| error.to_string())?;
            Ok(json!({ "ok": true }))
        }
        "open" => { open_native_path(&dir)?; Ok(json!({ "ok": true })) }
        _ => Err("不支持的素材操作".to_string()),
    }
}

#[tauri::command]
fn copy_note_assets(state: State<'_, AppState>, request: Value) -> Result<Value, String> {
    let source_id = request.get("sourceNoteId").and_then(Value::as_str).unwrap_or("");
    let target_id = request.get("targetNoteId").and_then(Value::as_str).unwrap_or("");
    if source_id.contains('/') || source_id.contains("..") || target_id.contains('/') || target_id.contains("..") { return Err("非法文档 id".to_string()); }
    let filenames: Vec<String> = request.get("filenames").and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let root = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let source = assets_dir(&root, source_id);
    let target = assets_dir(&root, target_id);
    fs::create_dir_all(&target).map_err(|error| error.to_string())?;
    let mut refs = Vec::new();
    let mut failures = Vec::new();
    for source_name in filenames {
        if source_name.contains('/') || source_name.contains("..") { failures.push(json!({ "filename": source_name, "reason": "非法文件名" })); continue; }
        let from = source.join(&source_name);
        if !from.exists() { failures.push(json!({ "filename": source_name, "reason": "源资产不存在" })); continue; }
        let mut filename = source_name.clone();
        let mut counter = 1;
        while target.join(&filename).exists() {
            let path = Path::new(&source_name);
            let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("asset");
            let ext = path.extension().and_then(|value| value.to_str()).unwrap_or("");
            filename = if ext.is_empty() { format!("{stem}-{counter}") } else { format!("{stem}-{counter}.{ext}") };
            counter += 1;
        }
        match fs::copy(&from, target.join(&filename)) {
            Ok(size) => refs.push(json!({
                "sourceFilename": source_name, "filename": filename,
                "url": format!("http://127.0.0.1:{}/{target_id}/{filename}", state.asset_port),
                "size": size, "mime": mime_for_name(&filename)
            })),
            Err(error) => failures.push(json!({ "filename": source_name, "reason": error.to_string() })),
        }
    }
    Ok(json!({ "refs": refs, "failures": failures }))
}

#[tauri::command]
fn list_note_orphans(state: State<'_, AppState>, note_id: String) -> Result<Vec<Value>, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let mut stmt = conn.prepare("SELECT filename,size,mime_type FROM orphan_assets WHERE note_id=?1 ORDER BY filename").map_err(|error| error.to_string())?;
    let rows = stmt.query_map([&note_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?))).map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for row in rows { let (filename, size, mime_type) = row.map_err(|error| error.to_string())?; result.push(json!({ "filename": filename, "size": size, "mimeType": mime_type, "protectedByHistory": false })); }
    Ok(result)
}

#[tauri::command]
fn preview_note_orphan(state: State<'_, AppState>, note_id: String, filename: String) -> Result<Value, String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let row: Option<(String, i64)> = conn.query_row("SELECT file_path,size FROM orphan_assets WHERE note_id=?1 AND filename=?2", [&note_id, &filename], |row| Ok((row.get(0)?, row.get(1)?))).ok();
    let Some((file_path, size)) = row else { return Ok(Value::Null); };
    drop(conn);
    let bytes = fs::read(store.workspace_root().join(file_path)).map_err(|error| error.to_string())?;
    let mime = mime_for_name(&filename);
    if mime.starts_with("image/") {
        Ok(json!({ "kind": "image", "data": format!("data:{mime};base64,{}", B64.encode(&bytes)), "size": size }))
    } else {
        Ok(json!({ "kind": "text", "data": String::from_utf8_lossy(&bytes).to_string(), "size": size }))
    }
}

#[tauri::command]
fn clean_note_orphans(state: State<'_, AppState>, note_id: String, filenames: Option<Vec<String>>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let rows: Vec<(i64, String, String, i64)> = {
        let mut stmt = conn.prepare("SELECT id,filename,file_path,size FROM orphan_assets WHERE note_id=?1").map_err(|error| error.to_string())?;
        let rows = stmt.query_map([&note_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).map_err(|error| error.to_string())?;
        let mut values = Vec::new(); for row in rows { values.push(row.map_err(|error| error.to_string())?); } values
    };
    let mut count = 0i64;
    let mut freed = 0i64;
    for (id, filename, file_path, size) in rows {
        if let Some(names) = &filenames { if !names.iter().any(|name| name == &filename) { continue; } }
        let _ = fs::remove_file(store.workspace_root().join(file_path));
        conn.execute("DELETE FROM orphan_assets WHERE id=?1", [id]).map_err(|error| error.to_string())?;
        count += 1; freed += size;
    }
    Ok(json!({ "count": count, "freedBytes": freed }))
}

#[tauri::command]
fn rename_asset_display(state: State<'_, AppState>, note_id: String, filename: String, new_name: String) -> Result<Value, String> {
    use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let new_name = new_name.trim();
    if new_name.is_empty() { return Err("名称不能为空".to_string()); }
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&note_id).map_err(|error| error.to_string())?;
    let path = format!("/{note_id}/{filename}");
    let ext = Path::new(&filename).extension().and_then(|value| value.to_str()).map(|value| format!(".{value}")).unwrap_or_default();
    let display = format!("{}{}", new_name.trim_end_matches(&ext), ext);
    let mut body = note.content.clone();
    let mut changed = 0usize;
    let mut search_from = 0usize;
    while let Some(start) = body[search_from..].find("<card") {
        let start = search_from + start;
        let Some(end) = body[start..].find('>') else { break; };
        let end = start + end + 1;
        let card = &body[start..end];
        if !card.contains("name=\"file\"") { search_from = end; continue; }
        let Some(value_marker) = card.find("value=\"data:") else { search_from = end; continue; };
        let value_start = start + value_marker + "value=\"data:".len();
        let Some(value_end_offset) = body[value_start..].find('"') else { break; };
        let value_end = value_start + value_end_offset;
        let encoded = &body[value_start..value_end];
        let decoded = percent_decode_str(encoded).decode_utf8().map(|value| value.to_string()).unwrap_or_else(|_| encoded.to_string());
        let Ok(mut value) = serde_json::from_str::<Value>(&decoded) else { search_from = end; continue; };
        let src = value.get("src").and_then(Value::as_str).unwrap_or("");
        if !src.ends_with(&path) { search_from = end; continue; }
        if let Some(object) = value.as_object_mut() { object.insert("name".to_string(), Value::String(display.clone())); }
        let next = utf8_percent_encode(&serde_json::to_string(&value).map_err(|error| error.to_string())?, NON_ALPHANUMERIC).to_string();
        body.replace_range(value_start..value_end, &next);
        changed += 1;
        search_from = value_start + next.len();
    }
    if changed == 0 { return Ok(json!({ "ok": false, "changed": 0 })); }
    match store.save_note(&note_id, &note.summary.title, &body, note.content_hash.as_deref()).map_err(|error| error.to_string())? {
        lakex_core::SaveOutcome::Saved(_) => Ok(json!({ "ok": true, "changed": changed })),
        lakex_core::SaveOutcome::Conflict(_) => Err("保存冲突，正文已被其他窗口修改".to_string()),
    }
}

#[tauri::command]
async fn restore_missing_quick_note_from_cloud(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let Some(settings) = load_s3_settings(&state.data_root)? else { return Ok(json!({ "ok": false, "reason": "no-cloud-config" })); };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint, region: settings.region, bucket: settings.bucket, prefix: settings.prefix,
        access_key: settings.access_key_id, secret_key: settings.secret_access_key, path_style: settings.force_path_style,
    }).map_err(|error| error.to_string())?;
    let Some(pointer) = s3.read_pointer().await.map_err(|error| error.to_string())? else { return Ok(json!({ "ok": false, "reason": "not-in-cloud" })); };
    let Some(index) = s3.read_quick_notes_index(&pointer.quick_notes.commit).await.map_err(|error| error.to_string())? else { return Ok(json!({ "ok": false, "reason": "not-in-cloud" })); };
    let value: Value = serde_json::from_slice(&index.bytes).map_err(|error| error.to_string())?;
    let Some(item) = value.get("items").and_then(Value::as_array).and_then(|items| items.iter().find(|item| item.get("id").and_then(Value::as_str) == Some(&id))) else { return Ok(json!({ "ok": false, "reason": "not-in-cloud" })); };
    let Some(hash) = item.get("contentHash").and_then(Value::as_str) else { return Ok(json!({ "ok": false, "reason": "object-missing" })); };
    let key = lakex_core::quick_note_body_key(hash).map_err(|error| error.to_string())?;
    let Some(body) = s3.read_object(&key).await.map_err(|error| error.to_string())? else { return Ok(json!({ "ok": false, "reason": "object-missing" })); };
    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
    writer.restore_quick_note_from_remote(&id, &body.bytes, hash).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn prepare_cloud_restore(state: State<'_, AppState>) -> Result<Value, String> {
    let Some(settings) = load_s3_settings(&state.data_root)? else { return Err("S3 未配置".to_string()); };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint, region: settings.region, bucket: settings.bucket, prefix: settings.prefix,
        access_key: settings.access_key_id, secret_key: settings.secret_access_key, path_style: settings.force_path_style,
    }).map_err(|error| error.to_string())?;
    if s3.read_pointer().await.map_err(|error| error.to_string())?.is_none() { return Err("云端没有可恢复的数据".to_string()); }
    let workspace = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let corrupt = state.data_root.join("corrupt");
    fs::create_dir_all(&corrupt).map_err(|error| error.to_string())?;
    let stamp = lakex_core::current_iso().replace([':', 'T'], "-");
    let quarantine = corrupt.join(format!("workspace-cloud-{stamp}"));
    if workspace.exists() { fs::rename(&workspace, &quarantine).map_err(|error| error.to_string())?; }
    fs::create_dir_all(&workspace).map_err(|error| error.to_string())?;
    Ok(json!({ "quarantinePath": quarantine.to_string_lossy() }))
}

fn find_or_create_container(plane: &mut lakex_core::WritePlaneGuard<'_>, parent: Option<&str>, title: &str, node_type: &str, space: Option<&str>) -> Result<String, String> {
    plane.find_or_create_child(parent, title, node_type, space).map_err(|error| error.to_string())
}

fn uuid_like() -> String {
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    format!("{millis}-{}", std::process::id())
}

#[tauri::command]
fn diary_open_date(state: State<'_, AppState>, date_key: String, _mode: Option<String>) -> Result<Value, String> {
    let parts: Vec<&str> = date_key.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 { return Err("日期格式应为 YYYY-MM-DD".to_string()); }
    let store = state.backend.desktop_store()?;
    let notebook = {
        let conn = store.lock().map_err(|error| error.to_string())?;
        conn.query_row("SELECT id FROM tree_nodes WHERE space='diary' AND node_type='notebook' AND deleted_at IS NULL LIMIT 1", [], |row| row.get::<_, String>(0)).ok()
    };
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    let notebook = match notebook {
        Some(id) => id,
        None => {
            let id = format!("diary-notebook-{}", uuid_like());
            plane.create_folder(&lakex_core::CreateFolder { id: &id, title: "日记", parent_id: None, node_type: "notebook", space: Some(lakex_core::DIARY_FOLDER_SPACE), sort_order: None }).map_err(|error| error.to_string())?;
            id
        }
    };
    let year = find_or_create_container(&mut plane, Some(&notebook), parts[0], "group", None)?;
    let month = find_or_create_container(&mut plane, Some(&year), &format!("{}-{}", parts[0], parts[1]), "group", None)?;
    let existing = plane.find_child_id(Some(&month), &date_key, "note").map_err(|error| error.to_string())?;
    if let Some(id) = existing { return Ok(json!({ "noteId": id, "created": false, "notebookId": notebook, "duplicates": [] })); }
    let id = format!("diary-{}", uuid_like());
    plane.create_diary_note(&id, &date_key, &month).map_err(|error| error.to_string())?;
    Ok(json!({ "noteId": id, "created": true, "notebookId": notebook, "duplicates": [] }))
}

#[tauri::command]
fn diary_to_quick_note(state: State<'_, AppState>, note_id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&note_id).map_err(|error| error.to_string())?;
    let kind = note.summary.kind.as_deref().unwrap_or("doc");
    if kind != "doc" { return Err("只有普通日记可以转为小记".to_string()); }
    let quick_id = format!("diaryq-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0));
    let body = note.content.replace(&format!("/{note_id}/"), &format!("/quick-notes/{quick_id}/")).replace(&format!("%2F{note_id}%2F"), &format!("%2Fquick-notes%2F{quick_id}%2F"));
    let source_assets = assets_dir(store.workspace_root(), &note_id);
    let target_assets = store.workspace_root().join("quick-notes").join("assets").join(&quick_id);
    let mut images = Vec::new();
    if let Ok(entries) = fs::read_dir(&source_assets) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() { continue; }
            let Some(filename) = entry.file_name().to_str().map(str::to_string) else { continue; };
            let mime = mime_for_name(&filename);
            if !body.contains(&filename) { continue; }
            let bytes = fs::read(&path).map_err(|error| error.to_string())?;
            fs::create_dir_all(&target_assets).map_err(|error| error.to_string())?;
            fs::copy(&path, target_assets.join(&filename)).map_err(|error| error.to_string())?;
            images.push(lakex_core::QuickNoteImageMeta { id: format!("img-{}", &hash_hex(&bytes)[..12]), filename, mime_type: mime, width: None, height: None, size: bytes.len() as i64, hash: hash_hex(&bytes) });
        }
    }
    let text = strip_html_to_text(&body);
    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
    writer.create_quick_note(&lakex_core::CreateQuickNote { id: &quick_id, text: &text, body: Some(&body), images: &images, tag_ids: &[] }).map_err(|error| error.to_string())?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.soft_delete_tree_node(&note_id).map_err(|error| error.to_string())?;
    Ok(json!({ "quickNoteId": quick_id, "droppedKinds": [], "carriedMediaCount": images.len() }))
}

#[tauri::command]
fn convert_quick_note(state: State<'_, AppState>, quick_note_id: String, notebook_id: String) -> Result<NoteDocument, String> {
    let reader = state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?;
    let doc = reader.read_quick_note(&quick_note_id).map_err(|error| error.to_string())?;
    let body = doc.content.as_ref().and_then(|content| content.get("body")).and_then(Value::as_str).unwrap_or("").to_string();
    let title = doc.preview_text.trim().chars().take(40).collect::<String>();
    let title = if title.is_empty() { "小记".to_string() } else { title };
    let new_id = format!("qn-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0));
    let marker = format!("/quick-notes/{quick_note_id}/");
    let new_marker = format!("/{new_id}/");
    let marker_encoded = format!("%2Fquick-notes%2F{quick_note_id}%2F");
    let new_marker_encoded = format!("%2F{new_id}%2F");
    let body = body.replace(&marker, &new_marker).replace(&marker_encoded, &new_marker_encoded);
    {
        let store = state.backend.desktop_store()?;
        let mut plane = store.write_plane().map_err(|error| error.to_string())?;
        plane.create_note(&lakex_core::CreateNote { id: &new_id, title: &title, parent_id: Some(&notebook_id), kind: "doc", sort_order: None }).map_err(|error| error.to_string())?;
        drop(plane);
        let target = lakex_core::note_body_path(store.workspace_root(), "doc", &new_id);
        fs::write(&target, &body).map_err(|error| error.to_string())?;
        let source_assets = store.workspace_root().join("quick-notes").join("assets").join(&quick_note_id);
        let target_assets = lakex_core::assets_dir(store.workspace_root(), &new_id);
        let _ = copy_tree_into(&source_assets, &target_assets);
        let conn = store.lock().map_err(|error| error.to_string())?;
        conn.execute("UPDATE notes SET text_cache=?2,md_cache=NULL,is_dirty=1 WHERE id=?1", rusqlite::params![&new_id, &body]).map_err(|error| error.to_string())?;
    }
    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
    writer.delete_quick_note(&quick_note_id).map_err(|error| error.to_string())?;
    writer.record_quick_conversion(&quick_note_id, &new_id, &notebook_id).map_err(|error| error.to_string())?;
    state.backend.desktop_store()?.read_note(&new_id).map_err(|error| error.to_string())
}

#[tauri::command]
fn ensure_trash_note_assets(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let root = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let dir = assets_dir(&root, &id);
    if dir.exists() {
        Ok(json!({ "warnings": [], "skipped": null }))
    } else {
        Ok(json!({ "warnings": ["该文档没有本地资产目录"], "skipped": null }))
    }
}

#[tauri::command]
fn copy_asset_image(state: State<'_, AppState>, note_id: String, filename: String) -> Result<Value, String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let path = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(&filename);
    if !path.exists() { return Err("图片不存在".to_string()); }
    let mime = mime_for_name(&filename);
    if !mime.starts_with("image/") { return Err("不是图片".to_string()); }
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("osascript").args(["-e", &format!("set the clipboard to (read (POSIX file \"{}\") as «class PNGf»)", path.to_string_lossy().replace('"', "\\\""))]).status();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("powershell").args(["-NoProfile", "-Command", &format!("Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('{}'))", path.to_string_lossy().replace('\'', "''"))]).status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status: Result<std::process::ExitStatus, std::io::Error> = Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "当前平台不支持图片剪贴板"));
    match status { Ok(status) if status.success() => Ok(json!({ "ok": true })), Ok(_) => Err("复制图片失败".to_string()), Err(error) => Err(error.to_string()) }
}

#[tauri::command]
fn save_asset_as(state: State<'_, AppState>, note_id: String, filename: String, suggested_name: Option<String>) -> Result<Value, String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let source = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(&filename);
    if !source.exists() { return Err("附件不存在".to_string()); }
    let dir = state.data_root.join("exports");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let name = safe_asset_filename(suggested_name.as_deref().unwrap_or(&filename));
    let target = dir.join(name);
    fs::copy(&source, &target).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": target.to_string_lossy(), "canceled": false }))
}

#[tauri::command]
fn list_removed_assets(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let assets = list_orphan_assets(state)?;
    Ok(assets.into_iter().map(|mut value| {
        if let Some(object) = value.as_object_mut() {
            object.insert("status".to_string(), Value::String("orphan".to_string()));
        }
        value
    }).collect())
}

#[tauri::command]
fn reveal_note_file(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    let kind = note.summary.kind.unwrap_or_else(|| "doc".to_string());
    let path = lakex_core::note_body_path(store.workspace_root(), &kind, &id);
    if !path.exists() { return Ok(json!({ "ok": false })); }
    reveal_native_path(&path)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn copy_asset_path(state: State<'_, AppState>, note_id: String, filename: String) -> Result<String, String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    Ok(assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(filename).to_string_lossy().to_string())
}

#[tauri::command]
fn list_orphan_assets(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let mut stmt = conn.prepare("SELECT id,note_id,filename,file_path,size,mime_type,detected_at FROM orphan_assets ORDER BY detected_at DESC").map_err(|error| error.to_string())?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, i64>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?))).map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for row in rows {
        let (id, note_id, filename, file_path, size, mime_type, detected_at) = row.map_err(|error| error.to_string())?;
        let (title, note_state): (Option<String>, Option<String>) = conn.query_row("SELECT title, CASE WHEN deleted_at IS NOT NULL THEN 'missing' WHEN trashed_at IS NOT NULL THEN 'trash' ELSE 'active' END FROM notes WHERE id=?1", [&note_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap_or((None, None));
        result.push(json!({ "id": id, "noteId": note_id, "filename": filename, "filePath": file_path, "size": size, "mimeType": mime_type, "detectedAt": detected_at, "noteTitle": title, "noteState": note_state }));
    }
    Ok(result)
}

#[tauri::command]
fn delete_orphan_asset(state: State<'_, AppState>, id: i64) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let row: Option<(String, i64)> = conn.query_row("SELECT file_path,size FROM orphan_assets WHERE id=?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).ok();
    if let Some((file_path, size)) = row {
        let _ = fs::remove_file(store.workspace_root().join(file_path));
        conn.execute("DELETE FROM orphan_assets WHERE id=?1", [id]).map_err(|error| error.to_string())?;
        Ok(json!({ "deleted": true, "freedBytes": size }))
    } else { Ok(json!({ "deleted": false, "freedBytes": 0 })) }
}

#[tauri::command]
fn clean_orphan_assets(state: State<'_, AppState>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let rows: Vec<(i64, String, i64)> = {
        let mut stmt = conn.prepare("SELECT id,file_path,size FROM orphan_assets").map_err(|error| error.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|error| error.to_string())?;
        let mut values = Vec::new();
        for row in rows { values.push(row.map_err(|error| error.to_string())?); }
        values
    };
    let mut count = 0i64;
    let mut freed = 0i64;
    for (id, file_path, size) in rows {
        let _ = fs::remove_file(store.workspace_root().join(file_path));
        conn.execute("DELETE FROM orphan_assets WHERE id=?1", [id]).map_err(|error| error.to_string())?;
        count += 1; freed += size;
    }
    Ok(json!({ "count": count, "freedBytes": freed }))
}

#[tauri::command]
fn read_orphan_preview(state: State<'_, AppState>, id: i64) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let row: Option<(String, String)> = conn.query_row("SELECT filename,file_path FROM orphan_assets WHERE id=?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).ok();
    let Some((filename, file_path)) = row else { return Err("孤儿资产不存在".to_string()); };
    drop(conn);
    let bytes = fs::read(store.workspace_root().join(file_path)).map_err(|_| "文件不存在".to_string())?;
    let mime = mime_for_name(&filename);
    let supported = mime.starts_with("image/") || mime == "application/pdf";
    let data_url = if supported && bytes.len() <= 12 * 1024 * 1024 { Some(format!("data:{mime};base64,{}", B64.encode(&bytes))) } else { None };
    Ok(json!({ "filename": filename, "mimeType": mime, "supported": supported, "dataUrl": data_url }))
}

#[tauri::command]
fn duplicate_notes(state: State<'_, AppState>, ids: Vec<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let mut results = Vec::new();
    let mut done = 0usize;
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    for (index, id) in ids.iter().enumerate() {
        let outcome = (|| -> Result<String, String> {
            let source = store.read_note(id).map_err(|error| error.to_string())?;
            let new_id = format!("dup-{millis}-{index}");
            let title = format!("{} 副本 {}", source.summary.title, lakex_core::current_iso());
            lakex_core::duplicate_note(store, id, &new_id, &title).map_err(|error| error.to_string())?;
            Ok(new_id)
        })();
        match outcome {
            Ok(new_id) => { done += 1; results.push(json!({ "id": id, "ok": true, "newId": new_id })); }
            Err(_) => results.push(json!({ "id": id, "ok": false, "reason": "failed" })),
        }
    }
    Ok(json!({
        "ok": done == ids.len(),
        "results": results,
        "summary": { "total": ids.len(), "done": done, "failed": ids.len() - done }
    }))
}

#[tauri::command]
fn batch_notes(state: State<'_, AppState>, payload: BatchNotesRequest) -> Result<Value, String> {
    let mut results = Vec::new();
    let mut done = 0usize;
    for id in &payload.ids {
        let outcome: Result<(), String> = (|| {
            match payload.action.as_str() {
                "trash" => {
                    if payload.space.as_deref() == Some("quickNotes") {
                        let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
                        writer.delete_quick_note(id).map_err(|error| error.to_string())
                    } else {
                        let store = state.backend.desktop_store()?;
                        store.write_plane().map_err(|error| error.to_string())?.soft_delete_tree_node(id).map(|_| ()).map_err(|error| error.to_string())
                    }
                }
                "move" => {
                    if payload.space.as_deref() == Some("quickNotes") { return Err("小记不支持移动".to_string()); }
                    let store = state.backend.desktop_store()?;
                    store.write_plane().map_err(|error| error.to_string())?.move_tree_node(id, payload.parent_id.as_deref(), None).map(|_| ()).map_err(|error| error.to_string())
                }
                "tag-add" => {
                    let reader = state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?;
                    let kind = if payload.space.as_deref() == Some("quickNotes") { "quickNote" } else { "note" };
                    let mut existing: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
                    for link in reader.list_tag_links(kind).map_err(|error| error.to_string())? {
                        existing.entry(link.target_id).or_default().push(link.tag_id);
                    }
                    let mut tags = existing.get(id).cloned().unwrap_or_default();
                    for tag in payload.tag_ids.as_deref().unwrap_or(&[]) {
                        if !tags.contains(tag) { tags.push(tag.clone()); }
                    }
                    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
                    if kind == "quickNote" {
                        writer.set_quick_note_tags(id, &tags).map(|_| ()).map_err(|error| error.to_string())
                    } else {
                        writer.set_note_tags(id, &tags).map(|_| ()).map_err(|error| error.to_string())
                    }
                }
                _ => Err("不支持的批量操作".to_string()),
            }
        })();
        if outcome.is_ok() { done += 1; }
        results.push(json!({ "id": id, "ok": outcome.is_ok(), "reason": outcome.err().map(|_| "failed") }));
    }
    Ok(json!({
        "ok": done == payload.ids.len(),
        "results": results,
        "summary": { "total": payload.ids.len(), "done": done, "failed": payload.ids.len() - done }
    }))
}


fn draft_dir(state: &AppState) -> PathBuf { state.data_root.join("drafts") }

#[tauri::command]
fn list_draft_journals(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let dir = draft_dir(&state);
    let mut result = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.path().extension().and_then(|value| value.to_str()) != Some("json") { continue; }
            if let Ok(raw) = fs::read(entry.path()) {
                if let Ok(value) = serde_json::from_slice::<Value>(&raw) { result.push(value); }
            }
        }
    }
    result.sort_by(|a, b| b.get("updatedAt").and_then(Value::as_str).unwrap_or("").cmp(a.get("updatedAt").and_then(Value::as_str).unwrap_or("")));
    Ok(result)
}

#[tauri::command]
fn save_draft_journal(state: State<'_, AppState>, entry: Value) -> Result<(), String> {
    let note_id = entry.get("noteId").and_then(Value::as_str).ok_or_else(|| "缺少 noteId".to_string())?;
    if note_id.contains('/') || note_id.contains("..") { return Err("非法 noteId".to_string()); }
    let dir = draft_dir(&state);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    fs::write(dir.join(format!("{note_id}.json")), serde_json::to_vec(&entry).map_err(|error| error.to_string())?).map_err(|error| error.to_string())
}

#[tauri::command]
fn delete_draft_journal(state: State<'_, AppState>, note_id: String) -> Result<(), String> {
    if note_id.contains('/') || note_id.contains("..") { return Err("非法 noteId".to_string()); }
    let _ = fs::remove_file(draft_dir(&state).join(format!("{note_id}.json")));
    Ok(())
}


fn copy_tree_into(source: &Path, target: &Path) -> Result<(), String> {
    if !source.exists() { return Ok(()); }
    fs::create_dir_all(target).map_err(|error| error.to_string())?;
    for entry in fs::read_dir(source).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        if from.is_dir() { copy_tree_into(&from, &to)?; } else { fs::copy(&from, &to).map_err(|error| error.to_string())?; }
    }
    Ok(())
}

fn zip_tree(zip: &mut zip::ZipWriter<std::fs::File>, root: &Path, rel: &Path) -> Result<usize, String> {
    let mut count = 0usize;
    for entry in fs::read_dir(root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let next_rel = rel.join(entry.file_name());
        if path.is_dir() { count += zip_tree(zip, &path, &next_rel)?; continue; }
        let name = next_rel.to_string_lossy().replace('\\', "/");
        zip.start_file(name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)).map_err(|error| error.to_string())?;
        let mut file = fs::File::open(&path).map_err(|error| error.to_string())?;
        std::io::copy(&mut file, zip).map_err(|error| error.to_string())?;
        count += 1;
    }
    Ok(count)
}

fn portable_dir(state: &AppState) -> PathBuf { state.data_root.join("portable") }

#[tauri::command]
fn pick_backup_dir(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let _ = &state;
    #[cfg(desktop)] {
        use tauri_plugin_dialog::DialogExt;
        return Ok(app.dialog().file().blocking_pick_folder().and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().to_string()));
    }
    #[cfg(mobile)] {
        let _ = app;
        let dir = state.data_root.join("workspace-backups");
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        return Ok(Some(dir.to_string_lossy().to_string()));
    }
}

#[tauri::command]
fn run_workspace_backup(state: State<'_, AppState>, dir: String) -> Result<Value, String> {
    let target_root = PathBuf::from(dir);
    fs::create_dir_all(&target_root).map_err(|error| error.to_string())?;
    let stamp = lakex_core::current_iso().replace([':', 'T'], "-");
    let target = target_root.join(format!("workspace-{stamp}"));
    fs::create_dir_all(&target).map_err(|error| error.to_string())?;
    let backup = lakex_core::run_backup(&state.data_root).map_err(|error| error.to_string())?;
    let group = Path::new(backup.main_file.as_deref().unwrap_or("")).parent().map(Path::to_path_buf).ok_or_else(|| "备份组不存在".to_string())?;
    copy_tree_into(&group, &target)?;
    let copied = ["metadata.sqlite3", "quick-notes.sqlite3", "notes", "usheets", "bitables", "boards", "inks", "note-assets", "drafts", "quick-notes"].iter().filter(|name| target.join(name).exists()).map(|name| name.to_string()).collect::<Vec<_>>();
    Ok(json!({ "backupPath": target.to_string_lossy(), "copiedDirs": copied }))
}

#[tauri::command]
fn portable_export_status(state: State<'_, AppState>) -> Result<Value, String> {
    let last = state.portable_last.lock().map_err(|error| error.to_string())?.clone();
    Ok(json!({
        "availability": { "available": true },
        "lastExport": last,
        "cloudActive": false,
        "lastSyncedAt": null
    }))
}

#[tauri::command]
fn portable_export_pick_dir(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let _ = &state;
    #[cfg(desktop)] {
        use tauri_plugin_dialog::DialogExt;
        return Ok(app.dialog().file().blocking_pick_folder().and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().to_string()));
    }
    #[cfg(mobile)] {
        let _ = app;
        let dir = portable_dir(&state);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        return Ok(Some(dir.to_string_lossy().to_string()));
    }
}

#[tauri::command]
async fn portable_export_run(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let _ = app.emit("portable-export-progress", json!({ "phase": "snapshot", "filesDone": 0, "filesTotal": 0, "bytesWritten": 0 }));
    let dir = portable_dir(&state);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let stamp = lakex_core::current_iso().replace([':', 'T'], "-");
    let staging = state.data_root.join("portable-staging").join(&stamp);
    fs::create_dir_all(&staging).map_err(|error| error.to_string())?;
    let backup = lakex_core::run_backup(&state.data_root).map_err(|error| error.to_string())?;
    let group = Path::new(backup.main_file.as_deref().unwrap_or("")).parent().map(Path::to_path_buf).ok_or_else(|| "备份组不存在".to_string())?;
    let workspace_stage = staging.join("workspace");
    copy_tree_into(&group, &workspace_stage)?;
    let _ = fs::remove_dir_all(workspace_stage.join("history"));
    let bytes_total = walk_size(&workspace_stage);
    let counts = portable_counts(&state, &workspace_stage)?;
    let manifest = json!({
        "format": "lakex-local-notes-portable", "formatVersion": 2, "appVersion": env!("CARGO_PKG_VERSION"),
        "exportedAt": lakex_core::current_iso(), "source": { "platform": "desktop" }, "layout": "desktop-workspace",
        "limitBytes": 4_294_967_296u64,
        "counts": { "notes": counts.0, "folders": counts.1, "quickNotes": counts.2, "tags": counts.3, "assets": counts.4, "bytes": bytes_total },
        "baseline": null
    });
    fs::write(staging.join("manifest.json"), serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    let target = dir.join(format!("LLN-{stamp}.zip.lln"));
    let file = fs::File::create(&target).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let mut entries = 0usize;
    entries += zip_tree(&mut zip, &staging.join("workspace"), &PathBuf::from("workspace"))?;
    zip.start_file("manifest.json", zip::write::SimpleFileOptions::default()).map_err(|error| error.to_string())?;
    std::io::copy(&mut fs::File::open(staging.join("manifest.json")).map_err(|error| error.to_string())?, &mut zip).map_err(|error| error.to_string())?;
    entries += 1;
    zip.finish().map_err(|error| error.to_string())?;
    let bytes = fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
    let last = json!({ "path": target.to_string_lossy(), "bytes": bytes, "exportedAt": lakex_core::current_iso() });
    *state.portable_last.lock().map_err(|error| error.to_string())? = Some(last.clone());
    let _ = fs::remove_dir_all(staging);
    let _ = app.emit("portable-export-progress", json!({ "phase": "write", "filesDone": entries, "filesTotal": entries, "bytesWritten": bytes }));
    Ok(json!({ "path": target.to_string_lossy(), "bytes": bytes, "entries": entries, "counts": manifest["counts"].clone() }))
}

fn walk_size(path: &Path) -> u64 {
    if path.is_file() { return fs::metadata(path).map(|meta| meta.len()).unwrap_or(0); }
    fs::read_dir(path).ok().map(|entries| entries.flatten().map(|entry| walk_size(&entry.path())).sum()).unwrap_or(0)
}

fn walk_files(path: &Path) -> i64 {
    if path.is_file() { return 1; }
    fs::read_dir(path).ok().map(|entries| entries.flatten().map(|entry| walk_files(&entry.path())).sum()).unwrap_or(0)
}

fn portable_counts(state: &AppState, workspace: &Path) -> Result<(i64, i64, i64, i64, i64), String> {
    let conn = state.backend.desktop_store()?.lock().map_err(|error| error.to_string())?;
    let notes = conn.query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL", [], |row| row.get(0)).unwrap_or(0);
    let folders = conn.query_row("SELECT COUNT(*) FROM tree_nodes WHERE node_type != 'note' AND deleted_at IS NULL", [], |row| row.get(0)).unwrap_or(0);
    let tags = conn.query_row("SELECT COUNT(*) FROM tags", [], |row| row.get(0)).unwrap_or(0);
    drop(conn);
    let quick = state.quick_store.as_ref().and_then(|store| store.list_quick_notes(Some(100000), Some(0)).ok()).map(|items| items.len() as i64).unwrap_or(0);
    let assets = walk_files(&workspace.join("note-assets")) + walk_files(&workspace.join("quick-notes/assets"));
    Ok((notes, folders, quick, tags, assets))
}

#[tauri::command]
fn portable_import_pick_file(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().add_filter("便携包", &["lln"]).blocking_pick_file().and_then(|path| path.into_path().ok());
    let path = picked.map(|path| path.to_string_lossy().to_string());
    if let Ok(mut slot) = state.portable_import_file.lock() { *slot = path.clone(); }
    Ok(path)
}

#[tauri::command]
fn portable_import_run(state: State<'_, AppState>) -> Result<Value, String> {
    let dir = portable_dir(&state);
    let selected = state.portable_import_file.lock().ok().and_then(|value| value.clone()).map(PathBuf::from);
    let source = if let Some(path) = selected { path } else {
        let mut files: Vec<PathBuf> = fs::read_dir(&dir).ok().map(|entries| entries.flatten().map(|entry| entry.path()).filter(|path| path.extension().and_then(|value| value.to_str()) == Some("lln")).collect()).unwrap_or_default();
        files.sort();
        files.pop().ok_or_else(|| "没有便携包".to_string())?
    };
    let file = fs::File::open(&source).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let mut manifest_bytes = Vec::new();
    {
        let mut entry = archive.by_name("manifest.json").map_err(|error| error.to_string())?;
        std::io::Read::read_to_end(&mut entry, &mut manifest_bytes).map_err(|error| error.to_string())?;
    }
    let manifest: Value = serde_json::from_slice(&manifest_bytes).map_err(|error| error.to_string())?;
    if manifest.get("format").and_then(Value::as_str) != Some("lakex-local-notes-portable") || manifest.get("formatVersion").and_then(Value::as_u64) != Some(2) {
        return Err("不是受支持的便携包".to_string());
    }
    let stamp = lakex_core::current_iso().replace([':', 'T'], "-");
    let staging = state.data_root.join("portable-staging").join(format!("import-{stamp}"));
    let workspace_stage = staging.join("workspace");
    fs::create_dir_all(&workspace_stage).map_err(|error| error.to_string())?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        let Some(name) = entry.enclosed_name().map(|path| path.to_path_buf()) else { continue; };
        let Some(rest) = name.strip_prefix("workspace").ok() else { continue; };
        let destination = workspace_stage.join(rest);
        if entry.is_dir() { fs::create_dir_all(&destination).map_err(|error| error.to_string())?; continue; }
        if let Some(parent) = destination.parent() { fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
        std::io::copy(&mut entry, &mut fs::File::create(&destination).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    }
    let index = rusqlite::Connection::open_with_flags(workspace_stage.join("metadata.sqlite3"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|error| error.to_string())?;
    index.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get::<_, i64>(0)).map_err(|error| error.to_string())?;
    let workspace = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let corrupt = state.data_root.join("corrupt");
    fs::create_dir_all(&corrupt).map_err(|error| error.to_string())?;
    let quarantine = corrupt.join(format!("workspace-portable-{stamp}"));
    if workspace.exists() { fs::rename(&workspace, &quarantine).map_err(|error| error.to_string())?; }
    fs::create_dir_all(&workspace).map_err(|error| error.to_string())?;
    copy_tree_into(&workspace_stage, &workspace)?;
    let quick_backup = workspace.join("quick-notes.sqlite3");
    if quick_backup.exists() {
        let quick_dir = workspace.join("quick-notes"); fs::create_dir_all(&quick_dir).map_err(|error| error.to_string())?;
        fs::rename(&quick_backup, quick_dir.join("metadata.sqlite3")).map_err(|error| error.to_string())?;
    }
    let _ = fs::remove_dir_all(staging);
    Ok(json!({ "ok": true, "quarantinePath": quarantine.to_string_lossy(), "quickNotesRestored": true, "requiresRestart": true }))
}


fn export_images(note_id: &str, body: &mut String, dir: &Path, state: &AppState) -> Result<Vec<String>, String> {
    let assets = assets_dir(state.backend.desktop_store()?.workspace_root(), note_id);
    let mut copied = Vec::new();
    if let Ok(entries) = fs::read_dir(assets) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() { continue; }
            let Some(filename) = entry.file_name().to_str().map(str::to_string) else { continue; };
            let needle = format!("/{note_id}/{filename}");
            if !body.contains(&needle) { continue; }
            fs::copy(&path, dir.join(&filename)).map_err(|error| error.to_string())?;
            *body = body.replace(&needle, &filename);
            copied.push(filename);
        }
    }
    Ok(copied)
}

#[tauri::command]
fn write_docx_export(title: &str, body: &str, path: &Path) -> Result<(), String> {
    let text = strip_html_to_text(body);
    let file = fs::File::create(path).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("[Content_Types].xml", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>").map_err(|error| error.to_string())?;
    zip.start_file("_rels/.rels", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>").map_err(|error| error.to_string())?;
    let mut document = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>");
    document.push_str(&format!("<w:p><w:pPr><w:pStyle w:val=\"Title\"/></w:pPr><w:r><w:t>{}</w:t></w:r></w:p>", xml_escape(title)));
    for line in text.lines() {
        let line = line.trim();
        if !line.is_empty() { document.push_str(&format!("<w:p><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>", xml_escape(line))); }
    }
    document.push_str("</w:body></w:document>");
    zip.start_file("word/document.xml", options).map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut zip, document.as_bytes()).map_err(|error| error.to_string())?;
    zip.finish().map_err(|error| error.to_string())?;
    Ok(())
}


#[tauri::command]
fn export_note(state: State<'_, AppState>, id: String, format: String, base_dir: Option<String>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note = store.read_note(&id).map_err(|error| error.to_string())?;
    let dir = base_dir.map(PathBuf::from).unwrap_or_else(|| state.data_root.join("exports"));
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let title = note.summary.title.clone();
    let filename = format!("{}.{}", safe_export_name(&title), format);
    let path = dir.join(filename);
    let mut body = note.content;
    let images = export_images(&id, &mut body, &dir, &state)?;
    if format == "docx" {
        write_docx_export(&title, &body, &path)?;
        return Ok(json!({ "format": format, "exportPath": path.to_string_lossy(), "imageCount": images.len(), "skipped": 0, "size": fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0) }));
    }
    let content = match format.as_str() {
        "html" => export_html(&title, &body),
        "markdown" | "md" => {
            let mut markdown = export_markdown(&title, &body);
            for image in &images { markdown.push_str(&format!("![{image}]({image})\n\n")); }
            markdown
        }
        "pdf" => return Err("Tauri 版本暂未支持 PDF 导出".to_string()),
        _ => return Err("不支持的导出格式".to_string()),
    };
    fs::write(&path, content.as_bytes()).map_err(|error| error.to_string())?;
    Ok(json!({
        "format": format,
        "exportPath": path.to_string_lossy(),
        "imageCount": images.len(),
        "skipped": 0,
        "size": content.len()
    }))
}

#[tauri::command]
fn pick_export_dir(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let _ = &state;
    #[cfg(desktop)] {
        use tauri_plugin_dialog::DialogExt;
        return Ok(app.dialog().file().blocking_pick_folder().and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().to_string()));
    }
    #[cfg(mobile)] {
        let _ = app;
        let dir = state.data_root.join("exports");
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        return Ok(Some(dir.to_string_lossy().to_string()));
    }
}

#[tauri::command]
fn pick_restore_backup_dir(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(desktop)] {
        use tauri_plugin_dialog::DialogExt;
        return Ok(app.dialog().file().blocking_pick_folder().and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().to_string()));
    }
    #[cfg(mobile)] { let _ = app; return Ok(None); }
}

#[tauri::command]
fn pick_backup_database(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    Ok(app.dialog().file().add_filter("SQLite", &["sqlite3", "db"]).blocking_pick_file().and_then(|path| path.into_path().ok()).map(|path| json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|value| value.to_str()).unwrap_or("metadata.sqlite3") })))
}

#[tauri::command]
fn open_export_dir(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.data_root.join("exports");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    open_native_path(&dir)
}

#[tauri::command]
fn read_asset_preview(state: State<'_, AppState>, note_id: String, filename: String) -> Result<Value, String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let path = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(&filename);
    let bytes = fs::read(&path).map_err(|_| "资产不存在".to_string())?;
    let mime = mime_for_name(&filename);
    let supported = mime.starts_with("image/") || mime == "application/pdf";
    let data_url = if supported && bytes.len() <= 12 * 1024 * 1024 {
        Some(format!("data:{mime};base64,{}", B64.encode(&bytes)))
    } else { None };
    Ok(json!({ "filename": filename, "mimeType": mime, "supported": supported, "dataUrl": data_url }))
}

#[tauri::command]
fn list_note_image_assets(state: State<'_, AppState>, note_id: String) -> Result<Vec<Value>, String> {
    let root = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id);
    let mut result = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() { continue; }
            let filename = entry.file_name().to_string_lossy().to_string();
            let mime = mime_for_name(&filename);
            if !mime.starts_with("image/") { continue; }
            let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            result.push(json!({ "filename": filename, "size": size, "mimeType": mime }));
        }
    }
    Ok(result)
}

#[tauri::command]
fn open_attachment(state: State<'_, AppState>, note_id: String, filename: String) -> Result<(), String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let path = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(filename);
    if !path.exists() { return Err("附件不存在".to_string()); }
    open_native_path(&path)
}

#[tauri::command]
fn show_attachment_in_folder(state: State<'_, AppState>, note_id: String, filename: String) -> Result<(), String> {
    if filename.contains('/') || filename.contains("..") { return Err("非法文件名".to_string()); }
    let path = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id).join(filename);
    if !path.exists() { return Err("附件不存在".to_string()); }
    reveal_native_path(&path)
}

#[tauri::command]
fn open_note_assets(state: State<'_, AppState>, note_id: String) -> Result<(), String> {
    let path = assets_dir(state.backend.desktop_store()?.workspace_root(), &note_id);
    std::fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    open_native_path(&path)
}

#[tauri::command]
fn reveal_data_folder(state: State<'_, AppState>, kind: String) -> Result<Value, String> {
    let workspace = state.backend.desktop_store()?.workspace_root().to_path_buf();
    let path = match kind.as_str() {
        "workspace" => workspace.clone(),
        "logs" => state.data_root.join("logs"),
        "assets" => workspace.join("note-assets"),
        "history" => workspace.join("history"),
        "quickNotes" => workspace.join("quick-notes"),
        "backups" => state.data_root.join("backups"),
        _ => state.data_root.clone(),
    };
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    open_native_path(&path)?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
fn list_missing_quick_notes(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let store = state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?;
    let cloud = lakex_core::load_s3_settings(&state.data_root).ok().flatten().is_some();
    let summaries = store.list_quick_notes(Some(10000), Some(0)).map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for summary in summaries {
        let Ok(doc) = store.read_quick_note(&summary.id) else { continue; };
        if !doc.body_missing { continue; }
        result.push(json!({
            "id": doc.id,
            "createdAt": doc.created_at,
            "updatedAt": doc.updated_at,
            "previewText": doc.preview_text,
            "imageCount": doc.image_count,
            "tags": doc.tags.join(", "),
            "hasSyncBase": false,
            "cloudConfigured": cloud,
            "hasTextCache": false,
            "recovery": if cloud { "cloud" } else { "none" }
        }));
    }
    Ok(result)
}

#[tauri::command]
fn purge_missing_quick_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let writer = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?;
    writer.delete_quick_note(&id).map_err(|error| error.to_string())?;
    writer.purge_quick_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn list_missing_bodies(state: State<'_, AppState>) -> Result<Vec<lakex_core::MissingBodyView>, String> {
    let store = state.backend.desktop_store()?;
    let baseline: std::collections::HashSet<String> = lakex_core::load_sync_baseline(&state.data_root).notes.into_iter().collect();
    let cloud = lakex_core::load_s3_settings(&state.data_root).ok().flatten().is_some();
    lakex_core::list_missing_bodies(store, &baseline, cloud).map_err(|error| error.to_string())
}

#[tauri::command]
fn purge_missing_body(state: State<'_, AppState>, note_id: String) -> Result<(), String> {
    let store = state.backend.desktop_store()?;
    lakex_core::purge_missing_body(store, &note_id).map_err(|error| error.to_string())
}

#[tauri::command]
fn run_data_health_check(state: State<'_, AppState>) -> Result<lakex_core::DataHealthReportView, String> {
    let store = state.backend.desktop_store()?;
    let settings = lakex_core::get_file_scan_settings(&state.data_root)?;
    lakex_core::data_health(store, settings.interval_hours).map_err(|error| error.to_string())
}

const UPDATE_MANIFEST_URL: &str = "https://github.com/gtycoder/lakex-local-notes/releases/latest/download/latest.json";
const RELEASE_PAGE_BASE: &str = "https://github.com/gtycoder/lakex-local-notes/releases/tag/";

fn update_idle(settings: &lakex_core::UpdateSettingsView) -> Value {
    json!({
        "status": "idle", "currentVersion": env!("CARGO_PKG_VERSION"), "lastCheckAt": null,
        "lastCheckWasAuto": false, "lastError": null, "manifest": null, "asset": null,
        "ignored": false, "progress": null, "downloadedPath": null,
        "settings": serde_json::to_value(settings).unwrap_or(Value::Null)
    })
}

fn compare_versions(a: &str, b: &str) -> i8 {
    let parse = |value: &str| value.trim_start_matches('v').split('.').map(|part| part.parse::<i64>().unwrap_or(0)).collect::<Vec<_>>();
    let left = parse(a); let right = parse(b);
    for index in 0..3 {
        let av = left.get(index).copied().unwrap_or(0);
        let bv = right.get(index).copied().unwrap_or(0);
        if av > bv { return 1; } if av < bv { return -1; }
    }
    0
}

fn ai_new_id(prefix: &str) -> String {
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    format!("{prefix}-{millis}-{}", std::process::id())
}

fn ai_writing_conversation(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let doc_refs: Option<String> = row.get(4)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?, "mode": row.get::<_, String>(1)?, "title": row.get::<_, String>(2)?,
        "promptText": row.get::<_, Option<String>>(3)?,
        "docRefs": doc_refs.and_then(|raw| serde_json::from_str::<Value>(raw.as_str()).ok()).unwrap_or_else(|| json!([])),
        "createdAt": row.get::<_, String>(5)?, "updatedAt": row.get::<_, String>(6)?
    }))
}

#[tauri::command]
fn pick_ai_local_files(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(paths) = app.dialog().file().add_filter("文件", &["png", "jpg", "jpeg", "webp", "gif", "pdf", "txt", "md", "json", "csv"]).blocking_pick_files() else { return Ok(Vec::new()); };
    let mut result = Vec::new();
    for path in paths {
        let path = path.into_path().map_err(|error| error.to_string())?;
        let filename = path.file_name().and_then(|value| value.to_str()).unwrap_or("file").to_string();
        let bytes = fs::read(&path).map_err(|error| error.to_string())?;
        let hash = hash_hex(&bytes);
        let token = format!("ai-{}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0), &hash[..12]);
        let dir = state.data_root.join("ai-assets").join(&token);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        fs::write(dir.join(&filename), &bytes).map_err(|error| error.to_string())?;
        result.push(json!({ "kind": "local", "token": token, "name": filename, "size": bytes.len(), "mimeType": mime_for_name(&filename) }));
    }
    Ok(result)
}

#[tauri::command]
fn ai_save_pasted_image(state: State<'_, AppState>, bytes: Vec<u8>, mime_type: String, name: Option<String>) -> Result<Value, String> {
    if bytes.is_empty() { return Err("图片为空".to_string()); }
    if !mime_type.starts_with("image/") { return Err("不是图片".to_string()); }
    let filename = safe_asset_filename(name.as_deref().unwrap_or("pasted-image.png"));
    let hash = hash_hex(&bytes);
    let token = format!("ai-{}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0), &hash[..12]);
    let dir = state.data_root.join("ai-assets").join(&token);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    fs::write(dir.join(&filename), &bytes).map_err(|error| error.to_string())?;
    Ok(json!({ "kind": "local", "token": token, "name": filename, "size": bytes.len(), "mimeType": mime_type }))
}

fn resolve_ai_messages(state: &AppState, messages: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    let Some(items) = messages.as_array() else { return result; };
    for message in items {
        let Some(parts) = message.get("content").and_then(Value::as_array) else { result.push(message.clone()); continue; };
        let mut resolved = Vec::new();
        for part in parts {
            let kind = part.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "text" { resolved.push(part.clone()); continue; }
            if kind == "local_file" {
                let Some(token) = part.get("file").and_then(|file| file.get("token")).and_then(Value::as_str) else { continue; };
                let dir = state.data_root.join("ai-assets").join(token);
                let Some(path) = fs::read_dir(&dir).ok().and_then(|mut entries| entries.next()).and_then(|entry| entry.ok()).map(|entry| entry.path()) else { continue; };
                let Ok(bytes) = fs::read(&path) else { continue; };
                let filename = path.file_name().and_then(|value| value.to_str()).unwrap_or("file");
                let mime = mime_for_name(filename);
                if mime.starts_with("image/") {
                    resolved.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{}", B64.encode(&bytes)) } }));
                } else if mime.starts_with("text/") {
                    resolved.push(json!({ "type": "text", "text": format!("[{}]\n{}", filename, String::from_utf8_lossy(&bytes)) }));
                }
            }
            if kind == "image" {
                let Some(asset) = part.get("asset") else { continue; };
                let note_id = asset.get("noteId").and_then(Value::as_str).unwrap_or("");
                let filename = asset.get("filename").and_then(Value::as_str).unwrap_or("");
                let path = assets_dir(state.backend.desktop_store().map(|store| store.workspace_root()).unwrap_or(&state.data_root), note_id).join(filename);
                if let Ok(bytes) = fs::read(&path) {
                    let mime = mime_for_name(filename);
                    if mime.starts_with("image/") { resolved.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{}", B64.encode(&bytes)) } })); }
                }
            }
        }
        let mut next = message.clone();
        if let Some(object) = next.as_object_mut() { object.insert("content".to_string(), Value::Array(resolved)); }
        result.push(next);
    }
    result
}

#[tauri::command]
fn ai_writing_list(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let mut stmt = conn.prepare("SELECT id,mode,title,prompt_text,doc_refs,created_at,updated_at FROM ai_writing_conversations ORDER BY updated_at DESC").map_err(|error| error.to_string())?;
    let rows = stmt.query_map([], ai_writing_conversation).map_err(|error| error.to_string())?;
    let mut result = Vec::new(); for row in rows { result.push(row.map_err(|error| error.to_string())?); } Ok(result)
}

#[tauri::command]
fn ai_writing_get(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let conversation = conn.query_row("SELECT id,mode,title,prompt_text,doc_refs,created_at,updated_at FROM ai_writing_conversations WHERE id=?1", [&id], ai_writing_conversation).ok();
    let Some(conversation) = conversation else { return Ok(Value::Null); };
    let mut stmt = conn.prepare("SELECT id,conversation_id,role,content,reasoning,duration_ms,stopped,error,sort_order,created_at,attach_refs FROM ai_writing_messages WHERE conversation_id=?1 ORDER BY sort_order ASC").map_err(|error| error.to_string())?;
    let rows = stmt.query_map([&id], |row| {
        let attach: Option<String> = row.get(10)?;
        Ok(json!({
            "id": row.get::<_, String>(0)?, "conversationId": row.get::<_, String>(1)?, "role": row.get::<_, String>(2)?,
            "content": row.get::<_, String>(3)?, "reasoning": row.get::<_, Option<String>>(4)?, "durationMs": row.get::<_, Option<i64>>(5)?,
            "stopped": row.get::<_, i64>(6)? != 0, "error": row.get::<_, Option<String>>(7)?, "sortOrder": row.get::<_, i64>(8)?,
            "createdAt": row.get::<_, String>(9)?, "attachRefs": attach.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).unwrap_or_else(|| json!([]))
        }))
    }).map_err(|error| error.to_string())?;
    let mut messages = Vec::new(); for row in rows { messages.push(row.map_err(|error| error.to_string())?); }
    Ok(json!({ "conversation": conversation, "messages": messages }))
}

#[tauri::command]
fn ai_writing_create(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let id = ai_new_id("aiconv"); let now = lakex_core::current_iso();
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("chat");
    let title = input.get("title").and_then(Value::as_str).unwrap_or("新的对话");
    let prompt = input.get("promptText").and_then(Value::as_str);
    let refs = serde_json::to_string(input.get("docRefs").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string());
    conn.execute("INSERT INTO ai_writing_conversations(id,mode,title,prompt_text,doc_refs,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?6)", rusqlite::params![&id, mode, title, prompt.unwrap_or(""), &refs, &now]).map_err(|error| error.to_string())?;
    Ok(json!({ "id": id, "mode": mode, "title": title, "promptText": prompt, "docRefs": input.get("docRefs").cloned().unwrap_or_else(|| json!([])), "createdAt": now, "updatedAt": now }))
}

#[tauri::command]
fn ai_writing_rename(state: State<'_, AppState>, id: String, title: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let now = lakex_core::current_iso();
    conn.execute("UPDATE ai_writing_conversations SET title=?2,updated_at=?3 WHERE id=?1", [&id, &title, &now]).map_err(|error| error.to_string())?;
    conn.query_row("SELECT id,mode,title,prompt_text,doc_refs,created_at,updated_at FROM ai_writing_conversations WHERE id=?1", [&id], ai_writing_conversation).map_err(|error| error.to_string())
}

#[tauri::command]
fn ai_writing_composer(state: State<'_, AppState>, id: String, patch: Value) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let now = lakex_core::current_iso();
    if let Some(mode) = patch.get("mode").and_then(Value::as_str) { conn.execute("UPDATE ai_writing_conversations SET mode=?2,updated_at=?3 WHERE id=?1", [&id, mode, &now]).map_err(|e| e.to_string())?; }
    if let Some(text) = patch.get("promptText").and_then(Value::as_str) { conn.execute("UPDATE ai_writing_conversations SET prompt_text=?2,updated_at=?3 WHERE id=?1", [&id, text, &now]).map_err(|e| e.to_string())?; }
    if let Some(refs) = patch.get("docRefs") { let raw = serde_json::to_string(refs).unwrap_or_else(|_| "[]".to_string()); conn.execute("UPDATE ai_writing_conversations SET doc_refs=?2,updated_at=?3 WHERE id=?1", [&id, &raw, &now]).map_err(|e| e.to_string())?; }
    conn.query_row("SELECT id,mode,title,prompt_text,doc_refs,created_at,updated_at FROM ai_writing_conversations WHERE id=?1", [&id], ai_writing_conversation).map_err(|error| error.to_string())
}

#[tauri::command]
fn ai_writing_delete(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    conn.execute("DELETE FROM ai_writing_messages WHERE conversation_id=?1", [&id]).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM ai_writing_conversations WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn ai_writing_append_message(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    let conversation_id = input.get("conversationId").and_then(Value::as_str).ok_or_else(|| "缺少 conversationId".to_string())?;
    let role = input.get("role").and_then(Value::as_str).unwrap_or("user");
    let content = input.get("content").and_then(Value::as_str).unwrap_or("");
    let id = ai_new_id("aimsg"); let now = lakex_core::current_iso();
    let order: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order),-1)+1 FROM ai_writing_messages WHERE conversation_id=?1", [conversation_id], |row| row.get(0)).unwrap_or(0);
    let reasoning = input.get("reasoning").and_then(Value::as_str);
    let duration = input.get("durationMs").and_then(Value::as_i64);
    let stopped = input.get("stopped").and_then(Value::as_bool).unwrap_or(false) as i64;
    let error = input.get("error").and_then(Value::as_str);
    let attach = serde_json::to_string(input.get("attachRefs").unwrap_or(&json!([]))).unwrap_or_else(|_| "[]".to_string());
    conn.execute("INSERT INTO ai_writing_messages(id,conversation_id,role,content,reasoning,duration_ms,stopped,error,sort_order,created_at,attach_refs) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)", rusqlite::params![&id, conversation_id, role, content, reasoning.unwrap_or(""), duration, stopped, error.unwrap_or(""), order, &now, &attach]).map_err(|e| e.to_string())?;
    conn.execute("UPDATE ai_writing_conversations SET updated_at=?2 WHERE id=?1", rusqlite::params![conversation_id, &now]).map_err(|e| e.to_string())?;
    Ok(json!({ "id": id, "conversationId": conversation_id, "role": role, "content": content, "reasoning": reasoning, "durationMs": duration, "stopped": stopped != 0, "error": error, "sortOrder": order, "createdAt": now, "attachRefs": input.get("attachRefs").cloned().unwrap_or_else(|| json!([])) }))
}

#[tauri::command]
fn ai_writing_update_message(state: State<'_, AppState>, id: String, patch: Value) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    if let Some(content) = patch.get("content").and_then(Value::as_str) { conn.execute("UPDATE ai_writing_messages SET content=?2 WHERE id=?1", rusqlite::params![&id, content]).map_err(|e| e.to_string())?; }
    if let Some(reasoning) = patch.get("reasoning").and_then(Value::as_str) { conn.execute("UPDATE ai_writing_messages SET reasoning=?2 WHERE id=?1", rusqlite::params![&id, reasoning]).map_err(|e| e.to_string())?; }
    if let Some(duration) = patch.get("durationMs").and_then(Value::as_i64) { conn.execute("UPDATE ai_writing_messages SET duration_ms=?2 WHERE id=?1", rusqlite::params![&id, duration]).map_err(|e| e.to_string())?; }
    if let Some(stopped) = patch.get("stopped").and_then(Value::as_bool) { conn.execute("UPDATE ai_writing_messages SET stopped=?2 WHERE id=?1", rusqlite::params![&id, stopped as i64]).map_err(|e| e.to_string())?; }
    if let Some(error) = patch.get("error").and_then(Value::as_str) { conn.execute("UPDATE ai_writing_messages SET error=?2 WHERE id=?1", rusqlite::params![&id, error]).map_err(|e| e.to_string())?; }
    let row = conn.query_row("SELECT id,conversation_id,role,content,reasoning,duration_ms,stopped,error,sort_order,created_at,attach_refs FROM ai_writing_messages WHERE id=?1", [&id], |row| {
        let attach: Option<String> = row.get(10)?;
        Ok(json!({ "id": row.get::<_, String>(0)?, "conversationId": row.get::<_, String>(1)?, "role": row.get::<_, String>(2)?, "content": row.get::<_, String>(3)?, "reasoning": row.get::<_, Option<String>>(4)?, "durationMs": row.get::<_, Option<i64>>(5)?, "stopped": row.get::<_, i64>(6)? != 0, "error": row.get::<_, Option<String>>(7)?, "sortOrder": row.get::<_, i64>(8)?, "createdAt": row.get::<_, String>(9)?, "attachRefs": attach.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).unwrap_or_else(|| json!([])) }))
    }).ok();
    Ok(row.unwrap_or(Value::Null))
}

#[tauri::command]
fn ai_writing_delete_last_assistant(state: State<'_, AppState>, conversation_id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let conn = store.lock().map_err(|error| error.to_string())?;
    conn.execute("DELETE FROM ai_writing_messages WHERE id = (SELECT id FROM ai_writing_messages WHERE conversation_id=?1 AND role='assistant' ORDER BY sort_order DESC LIMIT 1)", [&conversation_id]).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn ai_chat(app: tauri::AppHandle, state: State<'_, AppState>, request_id: String, messages: Value, options: Option<Value>) -> Result<Value, String> {
    let config = lakex_core::active_ai_config(&state.data_root)?.ok_or_else(|| "请先在设置中配置 AI Key".to_string())?;
    let resolved_messages = resolve_ai_messages(&state, &messages);
    let mut payload = json!({ "model": config.model, "messages": resolved_messages, "temperature": config.temperature, "stream": true });
    if let Some(thinking) = config.thinking { if let Some(object) = payload.as_object_mut() { object.insert("thinking".to_string(), json!({ "type": thinking })); } }
    if let Some(effort) = config.reasoning_effort { if let Some(object) = payload.as_object_mut() { object.insert("reasoning_effort".to_string(), Value::String(effort)); } }
    if let Some(Value::Object(options)) = options {
        if let Some(thinking) = options.get("thinking").and_then(Value::as_str) {
            if let Some(object) = payload.as_object_mut() { object.insert("thinking".to_string(), json!({ "type": thinking })); }
        }
    }
    let url = format!("{}/chat/completions", config.base_url.trim_end_matches('/'));
    let mut child = std::process::Command::new("curl")
        .args(["-fsSLN", "--max-time", "120", "-H", &format!("Authorization: Bearer {}", config.api_key), "-H", "Content-Type: application/json", "-d", &serde_json::to_string(&payload).map_err(|error| error.to_string())?, &url])
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().map_err(|error| error.to_string())?;
    if let Ok(mut processes) = state.ai_processes.lock() { processes.insert(request_id.clone(), child.id()); }
    let stdout = child.stdout.take().ok_or_else(|| "无法读取 AI 响应".to_string())?;
    let reader = std::io::BufReader::new(stdout);
    let mut text = String::new();
    let mut raw = String::new();
    for line in reader.lines().map_while(Result::ok) {
        raw.push_str(&line); raw.push('\n');
        let Some(data) = line.trim().strip_prefix("data:") else { continue; };
        let data = data.trim();
        if data == "[DONE]" { break; }
        let Ok(value) = serde_json::from_str::<Value>(data) else { continue; };
        let Some(delta) = value.get("choices").and_then(Value::as_array).and_then(|choices| choices.first()).and_then(|choice| choice.get("delta")) else { continue; };
        if let Some(reasoning) = delta.get("reasoning_content").and_then(Value::as_str) { if !reasoning.is_empty() { let _ = app.emit("ai-stream", json!({ "requestId": request_id, "delta": reasoning, "reasoning": true })); } }
        if let Some(content) = delta.get("content").and_then(Value::as_str) { if !content.is_empty() { text.push_str(content); let _ = app.emit("ai-stream", json!({ "requestId": request_id, "delta": content })); } }
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    if let Ok(mut processes) = state.ai_processes.lock() { processes.remove(&request_id); }
    if !status.success() {
        let mut stderr = String::new();
        if let Some(mut err) = child.stderr.take() { let _ = std::io::Read::read_to_string(&mut err, &mut stderr); }
        return Ok(json!({ "ok": false, "error": stderr }));
    }
    if text.is_empty() {
        if let Ok(response) = serde_json::from_str::<Value>(&raw) {
            if let Some(content) = response.get("choices").and_then(Value::as_array).and_then(|choices| choices.first()).and_then(|choice| choice.get("message")).and_then(|message| message.get("content")).and_then(Value::as_str) {
                text = content.to_string();
                if !text.is_empty() { let _ = app.emit("ai-stream", json!({ "requestId": request_id, "delta": text })); }
            }
        }
    }
    Ok(json!({ "ok": true, "text": text }))
}

#[tauri::command]
fn ai_cancel(state: State<'_, AppState>, request_id: String) -> Result<Value, String> {
    if let Ok(mut processes) = state.ai_processes.lock() {
        if let Some(pid) = processes.remove(&request_id) {
            #[cfg(target_os = "windows")]
            let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/F"]).status();
            #[cfg(not(target_os = "windows"))]
            let _ = std::process::Command::new("kill").args(["-TERM", &pid.to_string()]).status();
        }
    }
    Ok(json!({ "ok": true }))
}

fn ai_effective_config(state: &AppState, draft: Option<&Value>) -> Result<Option<lakex_core::ActiveAiConfig>, String> {
    let saved = lakex_core::active_ai_config(&state.data_root)?;
    let Some(draft) = draft else { return Ok(saved); };
    let mut base = saved.unwrap_or(lakex_core::ActiveAiConfig {
        base_url: "https://api.openai.com/v1".to_string(),
        model: "gpt-4o-mini".to_string(),
        api_key: String::new(),
        temperature: 0.7,
        reasoning_effort: None,
        thinking: None,
    });
    if let Some(value) = draft.get("baseUrl").and_then(Value::as_str) { if !value.trim().is_empty() { base.base_url = value.to_string(); } }
    if let Some(value) = draft.get("model").and_then(Value::as_str) { if !value.trim().is_empty() { base.model = value.to_string(); } }
    if let Some(value) = draft.get("temperature").and_then(Value::as_f64) { base.temperature = value; }
    if let Some(value) = draft.get("apiKey").and_then(Value::as_str) { if !value.trim().is_empty() { base.api_key = value.to_string(); } }
    if base.api_key.is_empty() { return Ok(None); }
    Ok(Some(base))
}

#[tauri::command]
fn ai_test_connection(state: State<'_, AppState>, draft: Option<Value>) -> Result<Value, String> {
    let config = ai_effective_config(&state, draft.as_ref())?;
    let Some(config) = config else { return Ok(json!({ "ok": false, "error": "未配置 API Key" })); };
    let url = format!("{}/models", config.base_url.trim_end_matches('/'));
    let output = std::process::Command::new("curl").args(["-fsSL", "--max-time", "20", "-H", &format!("Authorization: Bearer {}", config.api_key), &url]).output();
    match output {
        Ok(output) if output.status.success() => Ok(json!({ "ok": true })),
        Ok(output) => Ok(json!({ "ok": false, "error": String::from_utf8_lossy(&output.stderr).to_string(), "retryable": true })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

#[tauri::command]
fn ai_list_models(state: State<'_, AppState>, draft: Option<Value>) -> Result<Value, String> {
    let Some(config) = ai_effective_config(&state, draft.as_ref())? else { return Ok(json!({ "ok": false, "error": "未配置 API Key" })); };
    let url = format!("{}/models", config.base_url.trim_end_matches('/'));
    let output = std::process::Command::new("curl").args(["-fsSL", "--max-time", "20", "-H", &format!("Authorization: Bearer {}", config.api_key), &url]).output();
    match output {
        Ok(output) if output.status.success() => {
            let value: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
            let models: Vec<String> = value.get("data").and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
            Ok(json!({ "ok": true, "models": models }))
        }
        Ok(output) => Ok(json!({ "ok": false, "error": String::from_utf8_lossy(&output.stderr).to_string(), "retryable": true })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

#[tauri::command]
fn ai_get_settings(state: State<'_, AppState>) -> Result<lakex_core::AiSettingsView, String> {
    lakex_core::ai_settings_view(&state.data_root)
}

#[tauri::command]
fn ai_save_settings(state: State<'_, AppState>, patch: Value) -> Result<lakex_core::AiSettingsView, String> {
    lakex_core::ai_save_settings(&state.data_root, &patch)
}

#[tauri::command]
fn update_get_state(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = lakex_core::get_update_settings(&state.data_root)?;
    let current = state.update_state.lock().map_err(|error| error.to_string())?.clone();
    Ok(if current.is_null() { update_idle(&settings) } else { current })
}

#[tauri::command]
fn update_get_settings(state: State<'_, AppState>) -> Result<lakex_core::UpdateSettingsView, String> {
    lakex_core::get_update_settings(&state.data_root)
}

#[tauri::command]
fn update_set_settings(state: State<'_, AppState>, patch: Value) -> Result<lakex_core::UpdateSettingsView, String> {
    let mut settings = lakex_core::get_update_settings(&state.data_root)?;
    if let Some(value) = patch.get("autoCheck").and_then(Value::as_bool) { settings.auto_check = value; }
    if let Some(value) = patch.get("checkIntervalHours").and_then(Value::as_i64) { settings.check_interval_hours = value; }
    if let Some(value) = patch.get("autoDownload").and_then(Value::as_bool) { settings.auto_download = value; }
    if let Some(value) = patch.get("ignoredVersion").and_then(Value::as_str) { settings.ignored_version = value.to_string(); }
    lakex_core::save_update_settings(&state.data_root, &settings)?;
    Ok(settings)
}

#[tauri::command]
fn update_check(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let settings = lakex_core::get_update_settings(&state.data_root)?;
    let output = std::process::Command::new("curl").args(["-fsSL", "--max-time", "20", UPDATE_MANIFEST_URL]).output().map_err(|error| error.to_string())?;
    let now = lakex_core::current_iso();
    let manifest = if output.status.success() {
        serde_json::from_slice::<Value>(&output.stdout).ok()
    } else { None };
    let result = match manifest {
        Some(manifest) => {
            let version = manifest.get("version").and_then(Value::as_str).unwrap_or("");
            let ignored = !settings.ignored_version.is_empty() && settings.ignored_version == version;
            let newer = compare_versions(version, env!("CARGO_PKG_VERSION")) > 0;
            let os = if cfg!(target_os = "macos") { "macos" } else if cfg!(target_os = "windows") { "windows" } else { "android" };
            let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
            let asset = manifest.get("assets").and_then(Value::as_array).and_then(|assets| {
                assets.iter().find(|item| item.get("os").and_then(Value::as_str) == Some(os) && item.get("arch").and_then(Value::as_str) == Some(arch))
                    .or_else(|| assets.iter().find(|item| item.get("os").and_then(Value::as_str) == Some(os)))
                    .cloned()
            });
            json!({
                "status": if newer { "available" } else { "up-to-date" },
                "currentVersion": env!("CARGO_PKG_VERSION"), "lastCheckAt": now, "lastCheckWasAuto": false,
                "lastError": null, "manifest": manifest, "asset": asset, "ignored": ignored,
                "progress": null, "downloadedPath": null,
                "settings": serde_json::to_value(&settings).unwrap_or(Value::Null)
            })
        }
        None => json!({
            "status": "error", "currentVersion": env!("CARGO_PKG_VERSION"), "lastCheckAt": now,
            "lastCheckWasAuto": false, "lastError": "检查更新失败", "manifest": null, "asset": null,
            "ignored": false, "progress": null, "downloadedPath": null,
            "settings": serde_json::to_value(&settings).unwrap_or(Value::Null)
        }),
    };
    *state.update_state.lock().map_err(|error| error.to_string())? = result.clone();
    let _ = app.emit("update-state", result.clone());
    Ok(result)
}

#[tauri::command]
fn update_ignore_version(state: State<'_, AppState>, version: String) -> Result<Value, String> {
    let mut settings = lakex_core::get_update_settings(&state.data_root)?;
    settings.ignored_version = version;
    lakex_core::save_update_settings(&state.data_root, &settings)?;
    let mut current = state.update_state.lock().map_err(|error| error.to_string())?;
    if !current.is_null() {
        current["ignored"] = Value::Bool(true);
        current["settings"] = serde_json::to_value(&settings).unwrap_or(Value::Null);
    }
    Ok(if current.is_null() { update_idle(&settings) } else { current.clone() })
}

#[tauri::command]
fn update_open_release_page(state: State<'_, AppState>) -> Result<Value, String> {
    let version = state.update_state.lock().ok().and_then(|state| state.get("manifest").and_then(|m| m.get("version")).and_then(Value::as_str).map(str::to_string));
    let url = match version { Some(version) => format!("{RELEASE_PAGE_BASE}v{version}"), None => "https://github.com/gtycoder/lakex-local-notes/releases".to_string() };
    open_native_path(Path::new(&url))?;
    Ok(json!({ "ok": true, "url": url }))
}

#[tauri::command]
fn update_open_file(state: State<'_, AppState>) -> Result<Value, String> {
    let path = state.update_state.lock().ok().and_then(|state| state.get("downloadedPath").and_then(Value::as_str).map(str::to_string));
    let Some(path) = path else { return Ok(json!({ "ok": false, "path": "" })); };
    open_native_path(Path::new(&path))?;
    Ok(json!({ "ok": true, "path": path }))
}

#[tauri::command]
fn update_download(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let current = state.update_state.lock().map_err(|error| error.to_string())?.clone();
    let Some(asset) = current.get("asset") else { return Ok(current); };
    let Some(url) = asset.get("url").and_then(Value::as_str) else { return Ok(current); };
    let filename = asset.get("filename").and_then(Value::as_str).unwrap_or("update-download");
    let dir = state.data_root.join("updates");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let target = dir.join(safe_asset_filename(filename));
    let status = std::process::Command::new("curl").args(["-fsSL", "--max-time", "600", "-o", &target.to_string_lossy(), url]).status().map_err(|error| error.to_string())?;
    let mut next = current.clone();
    if status.success() {
        next["status"] = Value::String("downloaded".to_string());
        next["downloadedPath"] = Value::String(target.to_string_lossy().to_string());
        next["progress"] = json!({ "received": fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0), "total": asset.get("size").cloned().unwrap_or(Value::Null) });
    } else {
        next["status"] = Value::String("error".to_string());
        next["lastError"] = Value::String("下载安装包失败".to_string());
    }
    *state.update_state.lock().map_err(|error| error.to_string())? = next.clone();
    let _ = app.emit("update-state", next.clone());
    Ok(next)
}

#[tauri::command]
fn read_app_log(state: State<'_, AppState>, opts: Option<Value>) -> Result<lakex_core::AppLogView, String> {
    let get = |key: &str| opts.as_ref().and_then(|value| value.get(key));
    let keyword = get("keyword").and_then(Value::as_str);
    let max_lines = get("maxLines").and_then(Value::as_u64).map(|value| value as usize);
    let context = get("context").and_then(Value::as_u64).map(|value| value as usize);
    Ok(lakex_core::read_app_log(&state.data_root, keyword, max_lines, context))
}

#[tauri::command]
fn system_info(state: State<'_, AppState>) -> Result<lakex_core::SystemInfoView, String> {
    let store = state.backend.desktop_store()?;
    lakex_core::system_info(store, &state.data_root).map_err(|error| error.to_string())
}

#[tauri::command]
async fn s3_sync(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    test_prefix: Option<String>,
) -> Result<Value, String> {
    let _ = app.emit("sync-progress", json!({ "phase": "connect", "message": "正在同步…" }));
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let prefix = match test_prefix {
        Some(value) if !value.trim().is_empty() => format!("{}/{}", settings.prefix.trim_end_matches('/'), value.trim()),
        _ => settings.prefix.clone(),
    };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let device = format!("tauri-{}", std::process::id());
    if !s3.acquire_lock(&device, 120_000).await.map_err(|error| error.to_string())? {
        return Err("另一台设备正在同步".to_string());
    }
    let result = async {
        let old = s3.read_pointer().await.map_err(|error| error.to_string())?;
        let baseline = lakex_core::load_sync_baseline(&state.data_root);
        let _ = app.emit("sync-progress", json!({ "phase": "download", "message": "正在合并远端…" }));
        let merge = if let Some(pointer) = old.clone() {
            if let Some(index) = s3.read_lake_index(&pointer.lake.commit).await.map_err(|error| error.to_string())? {
                let store = state.backend.desktop_store()?;
                Some(lakex_core::merge_lake_index(store, &s3, &index.bytes, Some(&baseline)).await.map_err(|error| error.to_string())?)
            } else { None }
        } else { None };
        let store = state.backend.desktop_store()?;
        let _ = app.emit("sync-progress", json!({ "phase": "upload", "message": "正在发布本地变更…" }));
        let publish = lakex_core::publish_full_snapshot(store, &state.data_root, &s3).await.map_err(|error| error.to_string())?;
        lakex_core::mark_workspace_synced(store).map_err(|error| error.to_string())?;
        let _ = lakex_core::save_sync_baseline(store, &state.data_root);
        let generation = if let Some(old) = old {
            if let Some(mut pointer) = s3.read_pointer().await.map_err(|error| error.to_string())? {
                pointer.epoch = old.epoch;
                pointer.generation = old.generation.saturating_add(1);
                s3.put_json("meta/pointer.json", &serde_json::to_value(&pointer).map_err(|error| error.to_string())?)
                    .await
                    .map_err(|error| error.to_string())?;
                pointer.generation
            } else { 1 }
        } else { 1 };
        let _ = app.emit("sync-progress", json!({ "phase": "done", "message": "同步完成" }));
        let _ = app.emit("library-changed", json!({ "channel": "sync" }));
        let completed = lakex_core::current_iso();
        let merge_value = serde_json::to_value(&merge).unwrap_or_else(|_| json!({}));
        let publish_value = serde_json::to_value(&publish).unwrap_or_else(|_| json!({}));
        let status = json!({
            "phase": "success", "message": "同步完成", "lastSyncedAt": completed, "pendingChanges": 0,
            "lastResult": {
                "uploaded": publish_value.get("notes").and_then(Value::as_u64).unwrap_or(0) + publish_value.get("quickNotes").and_then(Value::as_u64).unwrap_or(0),
                "downloaded": merge_value.get("notesInserted").and_then(Value::as_u64).unwrap_or(0) + merge_value.get("notesUpdated").and_then(Value::as_u64).unwrap_or(0),
                "conflicts": merge_value.get("conflicts").and_then(Value::as_u64).unwrap_or(0),
                "manifestId": generation.to_string(), "completedAt": completed
            }
        });
        if let Ok(mut slot) = state.sync_status.lock() { *slot = status; }
        Ok::<Value, String>(json!({ "merge": merge, "publish": publish, "generation": generation }))
    }
    .await;
    if let Err(error) = &result {
        let _ = app.emit("sync-progress", json!({ "phase": "done", "message": "同步失败", "error": error }));
    }
    let _ = s3.release_lock(&device).await;
    result
}

#[tauri::command]
async fn s3_publish_initial(
    state: State<'_, AppState>,
    test_prefix: Option<bool>,
) -> Result<lakex_core::PublishReport, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let prefix = if test_prefix.unwrap_or(false) {
        format!("{}/tauri-initial-{stamp}", settings.prefix.trim_end_matches('/'))
    } else {
        settings.prefix.clone()
    };
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let store = state.backend.desktop_store()?;
    let report = lakex_core::publish_initial(store, &state.data_root, &s3, &format!("tauri-{stamp}"))
        .await
        .map_err(|error| error.to_string())?;
    lakex_core::mark_workspace_synced(store).map_err(|error| error.to_string())?;
    Ok(report)
}

#[tauri::command]
async fn s3_publish_local(state: State<'_, AppState>) -> Result<lakex_core::PublishReport, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let prefix = format!("{}/tauri-publish-{stamp}", settings.prefix.trim_end_matches('/'));
    let s3 = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let store = state.backend.desktop_store()?;
    let report = lakex_core::publish_full_snapshot(store, &state.data_root, &s3).await.map_err(|error| error.to_string())?;
    lakex_core::mark_workspace_synced(store).map_err(|error| error.to_string())?;
    Ok(report)
}

#[tauri::command]
async fn s3_import_remote(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<lakex_core::ImportReport, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let store = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let pointer = store.read_pointer().await.map_err(|error| error.to_string())?.ok_or_else(|| "云端为空".to_string())?;
    let index = store
        .read_lake_index(&pointer.lake.commit)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "远端 lake 索引不存在".to_string())?;
    let value: Value = serde_json::from_slice(&index.bytes).map_err(|error| error.to_string())?;
    let notes = value.get("notes").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut bodies = std::collections::HashMap::new();
    for note in notes.iter().take(limit.unwrap_or(usize::MAX)) {
        let Some(id) = note.get("id").and_then(Value::as_str) else { continue };
        let Some(hash) = note.get("contentHash").and_then(Value::as_str) else { continue };
        let key = lake_body_key(id, hash).map_err(|error| error.to_string())?;
        if let Some(object) = store.read_object(&key).await.map_err(|error| error.to_string())? {
            bodies.insert(hash.to_string(), object.bytes);
        }
    }
    let store_ref = state.backend.desktop_store()?;
    let mut report = lakex_core::apply_lake_index(store_ref, &index.bytes, &bodies, limit).map_err(|error| error.to_string())?;
    for note in notes.iter().take(limit.unwrap_or(usize::MAX)) {
        let Some(id) = note.get("id").and_then(Value::as_str) else { continue };
        let Some(assets_hash) = note.get("assetsHash").and_then(Value::as_str) else { continue };
        let Some(declaration) = store
            .read_asset_declaration(S3Space::Lake, id, assets_hash)
            .await
            .map_err(|error| error.to_string())?
        else { continue };
        let Ok(value) = serde_json::from_slice::<Value>(&declaration.bytes) else { continue };
        let Some(assets) = value.get("assets").and_then(Value::as_array) else { continue };
        let dir = assets_dir(store_ref.workspace_root(), id);
        std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        for asset in assets {
            let Some(filename) = asset.get("filename").and_then(Value::as_str) else { continue };
            let key = lakex_core::lake_asset_key(id, filename).map_err(|error| error.to_string())?;
            if let Some(object) = store.read_object(&key).await.map_err(|error| error.to_string())? {
                std::fs::write(dir.join(filename), object.bytes).map_err(|error| error.to_string())?;
                report.assets += 1;
            }
        }
    }
    if let Some(quick_write) = state.quick_write.as_ref() {
        if let Some(quick_index) = store
            .read_quick_notes_index(&pointer.quick_notes.commit)
            .await
            .map_err(|error| error.to_string())?
        {
            if let Ok(value) = serde_json::from_slice::<Value>(&quick_index.bytes) {
                if let Some(tags) = value.get("tags").and_then(Value::as_array) {
                    for tag in tags {
                        if let Some(name) = tag.get("name").and_then(Value::as_str) {
                            let _ = quick_write.create_tag(name);
                        }
                    }
                }
                let known_tags: std::collections::HashSet<String> = state
                    .quick_store
                    .as_ref()
                    .and_then(|quick| quick.list_tags().ok())
                    .unwrap_or_default()
                    .into_iter()
                    .map(|tag| tag.id)
                    .collect();
                if let Some(items) = value.get("items").and_then(Value::as_array) {
                    for item in items {
                        let Some(id) = item.get("id").and_then(Value::as_str) else { continue };
                        let Some(hash) = item.get("contentHash").and_then(Value::as_str) else { continue };
                        let assets_hash = item.get("assetsHash").and_then(Value::as_str);
                        let key = lakex_core::quick_note_body_key(hash).map_err(|error| error.to_string())?;
                        let Some(object) = store.read_object(&key).await.map_err(|error| error.to_string())? else { continue };
                        let Ok(envelope) = serde_json::from_slice::<Value>(&object.bytes) else { continue };
                        let text = envelope.get("text").and_then(Value::as_str).unwrap_or("");
                        let body = envelope.get("body").and_then(Value::as_str);
                        let images: Vec<lakex_core::QuickNoteImageMeta> = envelope
                            .get("images")
                            .cloned()
                            .and_then(|value| serde_json::from_value(value).ok())
                            .unwrap_or_default();
                        if let Some(assets_hash) = assets_hash {
                            if let Some(declaration) = store
                                .read_asset_declaration(S3Space::QuickNotes, id, assets_hash)
                                .await
                                .map_err(|error| error.to_string())?
                            {
                                if let Ok(value) = serde_json::from_slice::<Value>(&declaration.bytes) {
                                    let dir = store_ref.workspace_root().join("quick-notes").join("assets").join(id);
                                    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                                    if let Some(assets) = value.get("assets").and_then(Value::as_array) {
                                        for asset in assets {
                                            let Some(filename) = asset.get("filename").and_then(Value::as_str) else { continue };
                                            let key = lakex_core::quick_note_asset_key(id, filename).map_err(|error| error.to_string())?;
                                            if let Some(object) = store.read_object(&key).await.map_err(|error| error.to_string())? {
                                                std::fs::write(dir.join(filename), object.bytes).map_err(|error| error.to_string())?;
                                                report.quick_assets += 1;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let tag_ids: Vec<String> = item
                            .get("tagIds")
                            .and_then(Value::as_array)
                            .map(|values| values.iter().filter_map(Value::as_str).filter(|tag| known_tags.contains(*tag)).map(str::to_string).collect())
                            .unwrap_or_default();
                        if quick_write
                            .create_quick_note(&lakex_core::CreateQuickNote {
                                id,
                                text,
                                body,
                                images: &images,
                                tag_ids: &tag_ids,
                            })
                            .is_ok()
                        {
                            report.quick_notes += 1;
                        }
                    }
                }
            }
        }
    }
    let _ = lakex_core::save_sync_baseline(store_ref, &state.data_root);
    let _ = app.emit("library-changed", json!({ "channel": "import" }));
    Ok(report)
}

#[tauri::command]
fn s3_settings(state: State<'_, AppState>) -> Result<Option<DesktopS3Settings>, String> {
    load_s3_settings(&state.data_root)
}

#[tauri::command]
fn set_s3_settings(state: State<'_, AppState>, settings: DesktopS3Settings) -> Result<(), String> {
    save_s3_settings(&state.data_root, &settings)
}

#[tauri::command]
async fn test_s3_connection(state: State<'_, AppState>) -> Result<String, String> {
    let settings = load_s3_settings(&state.data_root)?.ok_or_else(|| "S3 未配置".to_string())?;
    let store = S3Store::open(S3Config {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        prefix: settings.prefix,
        access_key: settings.access_key_id,
        secret_key: settings.secret_access_key,
        path_style: settings.force_path_style,
    })
    .map_err(|error| error.to_string())?;
    let pointer = store.read_pointer().await.map_err(|error| error.to_string())?;
    Ok(match pointer {
        Some(pointer) => format!("连接成功 · epoch {} · generation {}", pointer.epoch, pointer.generation),
        None => "连接成功 · 云端为空".to_string(),
    })
}

#[tauri::command]
fn list_sync_conflicts(state: State<'_, AppState>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let (items, unacked) = lakex_core::list_sync_conflicts(store).map_err(|error| error.to_string())?;
    Ok(json!({ "items": items, "unacked": unacked }))
}

#[tauri::command]
fn ack_sync_conflicts(state: State<'_, AppState>, ids: Option<Vec<String>>) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    lakex_core::ack_sync_conflicts(store, ids.as_deref().unwrap_or(&[])).map_err(|error| error.to_string())?;
    let (_, unacked) = lakex_core::list_sync_conflicts(store).map_err(|error| error.to_string())?;
    Ok(json!({ "acked": ids.map(|v| v.len()).unwrap_or(0), "unacked": unacked }))
}

#[tauri::command]
fn restore_sync_conflict(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let store = state.backend.desktop_store()?;
    let note_id: Option<String> = store.lock().ok().and_then(|conn| conn.query_row("SELECT note_id FROM sync_conflicts WHERE id=?1", [&id], |row| row.get(0)).ok());
    match lakex_core::restore_sync_conflict(store, &id) {
        Ok(()) => Ok(json!({ "ok": true, "noteId": note_id, "restoredFromHistory": true })),
        Err(error) => Ok(json!({ "ok": false, "reason": "history-missing", "message": error.to_string() })),
    }
}

#[tauri::command]
fn latest_backup_dir(state: State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(lakex_core::latest_backup_dir(&state.data_root).map(|path| path.to_string_lossy().to_string()))
}

#[tauri::command]
fn restore_backup_dir(state: State<'_, AppState>, dir: String) -> Result<Value, String> {
    let quarantine = lakex_core::restore_backup_workspace(&state.data_root, std::path::Path::new(&dir)).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "quarantinePath": quarantine, "requiresRestart": true }))
}

#[tauri::command]
fn latest_backup(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(match lakex_core::latest_backup_file(&state.data_root) {
        Some(path) => json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|name| name.to_str()).unwrap_or("metadata.sqlite3") }),
        None => Value::Null,
    })
}

#[tauri::command]
fn restore_backup(state: State<'_, AppState>, file_path: String) -> Result<Value, String> {
    let quarantine = lakex_core::restore_backup_main(&state.data_root, std::path::Path::new(&file_path)).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "quarantinePath": quarantine, "requiresRestart": true }))
}

#[tauri::command]
fn confirm_relaunch(app: tauri::AppHandle) {
    app.request_restart();
}

#[tauri::command]
fn run_backup_now(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = lakex_core::get_backup_settings(&state.data_root)?;
    let result = lakex_core::run_backup(&state.data_root).map_err(|error| error.to_string())?;
    let _ = lakex_core::prune_backups(&state.data_root, settings.keep_count, settings.max_total_bytes);
    Ok(json!({ "state": result, "message": "备份完成" }))
}

#[tauri::command]
fn backup_usage(state: State<'_, AppState>) -> Result<lakex_core::BackupUsageView, String> {
    Ok(lakex_core::backup_usage(&state.data_root))
}

#[tauri::command]
fn s3_gc_settings(state: State<'_, AppState>) -> Result<lakex_core::S3GcSettingsView, String> {
    lakex_core::get_s3_gc_settings(&state.data_root)
}

#[tauri::command]
fn set_s3_gc_settings(state: State<'_, AppState>, settings: lakex_core::S3GcSettingsView) -> Result<(), String> {
    lakex_core::save_s3_gc_settings(&state.data_root, &settings)
}

#[tauri::command]
fn list_s3_gc_log() -> Result<Vec<Value>, String> { Ok(Vec::new()) }

#[tauri::command]
fn file_scan_settings(state: State<'_, AppState>) -> Result<lakex_core::FileScanSettingsView, String> {
    lakex_core::get_file_scan_settings(&state.data_root)
}

#[tauri::command]
fn set_file_scan_settings(state: State<'_, AppState>, settings: lakex_core::FileScanSettingsView) -> Result<(), String> {
    lakex_core::save_file_scan_settings(&state.data_root, &settings)
}

#[tauri::command]
fn backup_settings(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(json!({ "settings": lakex_core::get_backup_settings(&state.data_root)?, "state": null }))
}

#[tauri::command]
fn set_backup_settings(state: State<'_, AppState>, settings: lakex_core::BackupSettingsView) -> Result<Value, String> {
    lakex_core::save_backup_settings(&state.data_root, &settings)?;
    Ok(json!({ "settings": settings }))
}

#[tauri::command]
fn sync_settings(state: State<'_, AppState>) -> Result<SyncSettingsView, String> {
    get_sync_settings(&state.data_root)
}

#[tauri::command]
fn set_sync_settings(state: State<'_, AppState>, settings: SyncSettingsView) -> Result<SyncSettingsView, String> {
    save_sync_settings(&state.data_root, &settings)
}

#[tauri::command]
fn history_settings(state: State<'_, AppState>) -> Result<lakex_core::HistorySettingsView, String> {
    get_history_settings(&state.data_root)
}

#[tauri::command]
fn set_history_settings(state: State<'_, AppState>, settings: lakex_core::HistorySettingsView) -> Result<(), String> {
    save_history_settings(&state.data_root, &settings)
}

#[tauri::command]
fn cleanup_history(state: State<'_, AppState>) -> Result<lakex_core::HistoryCleanupOutcome, String> {
    let settings = get_history_settings(&state.data_root)?;
    let store = state.backend.desktop_store()?;
    let outcome = store
        .cleanup_history(settings.max_snapshots, settings.retention_days)
        .map_err(|error| error.to_string())?;
    lakex_core::record_last_history_cleanup(&state.data_root, outcome.deleted_snapshots as i64, outcome.freed_bytes as i64)?;
    Ok(outcome)
}

#[tauri::command]
fn last_history_cleanup(state: State<'_, AppState>) -> Result<Option<lakex_core::LastHistoryCleanupView>, String> {
    lakex_core::get_last_history_cleanup(&state.data_root)
}

#[tauri::command]
fn create_history_snapshot(
    state: State<'_, AppState>,
    note_id: String,
    protected_days: Option<u32>,
) -> Result<Option<i64>, String> {
    let store = state.backend.desktop_store()?;
    store
        .create_history_snapshot(&note_id, None, protected_days)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn restore_history(state: State<'_, AppState>, history_id: i64) -> Result<(), String> {
    let store = state.backend.desktop_store()?;
    store.restore_history(history_id).map_err(|error| error.to_string())
}

#[tauri::command]
fn delete_history(state: State<'_, AppState>, history_id: i64) -> Result<(), String> {
    let store = state.backend.desktop_store()?;
    store.delete_history(history_id).map_err(|error| error.to_string())
}

#[tauri::command]
fn list_note_history(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<Vec<NoteHistoryEntry>, String> {
    let store = state.backend.desktop_store()?;
    let history = store.history_store().map_err(|error| error.to_string())?;
    history.list_note_history(&note_id).map_err(|error| error.to_string())
}

#[tauri::command]
fn preview_history_snapshot(
    state: State<'_, AppState>,
    history_id: i64,
) -> Result<Option<lakex_core::HistorySnapshot>, String> {
    let store = state.backend.desktop_store()?;
    let history = store.history_store().map_err(|error| error.to_string())?;
    match history.read_history_snapshot(history_id) {
        Ok(snapshot) => Ok(Some(snapshot)),
        Err(HistoryError::NotFound(_)) | Err(HistoryError::SnapshotFileMissing(_)) | Err(HistoryError::CorruptSnapshot(_)) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn get_history_stats(state: State<'_, AppState>) -> Result<lakex_core::HistoryStats, String> {
    let store = state.backend.desktop_store()?;
    let history = store.history_store().map_err(|error| error.to_string())?;
    history.stats().map_err(|error| error.to_string())
}

#[tauri::command]
fn stage_quick_note_image(state: State<'_, AppState>, draft_id: String, bytes: Vec<u8>, filename: String) -> Result<Value, String> {
    stage_quick_note_asset(&state, &draft_id, &filename, &bytes)
}

#[tauri::command]
fn stage_quick_note_file(state: State<'_, AppState>, draft_id: String, bytes: Vec<u8>, filename: String) -> Result<Value, String> {
    stage_quick_note_asset(&state, &draft_id, &filename, &bytes)
}

#[tauri::command]
fn discard_staged_quick_note_image(state: State<'_, AppState>, draft_id: String, id: String) -> Result<(), String> {
    let dir = quick_staging_dir(&state, &draft_id)?;
    let _ = fs::remove_file(dir.join(&id));
    let _ = fs::remove_file(dir.join(format!("{id}.json")));
    Ok(())
}

#[tauri::command]
fn discard_quick_note_draft(state: State<'_, AppState>, draft_id: String) -> Result<(), String> {
    let dir = quick_staging_dir(&state, &draft_id)?;
    let _ = fs::remove_dir_all(dir);
    Ok(())
}

#[tauri::command]
fn create_quick_note(
    state: State<'_, AppState>,
    id: String,
    text: String,
    body: Option<String>,
    images: Vec<QuickNoteImageMeta>,
    tag_ids: Vec<String>,
    draft_id: Option<String>,
    staged_image_ids: Option<Vec<String>>,
) -> Result<lakex_core::QuickNoteWriteReceipt, String> {
    let mut body = body.unwrap_or_default();
    let staged = promote_staged_images(&state, draft_id.as_deref(), &id, staged_image_ids.as_deref().unwrap_or(&[]), &mut body)?;
    let mut images = images;
    images.extend(staged);
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .create_quick_note(&CreateQuickNote {
            id: &id,
            text: &text,
            body: if body.is_empty() { None } else { Some(&body) },
            images: &images,
            tag_ids: &tag_ids,
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn update_quick_note(
    state: State<'_, AppState>,
    id: String,
    text: String,
    body: Option<String>,
    images: Vec<QuickNoteImageMeta>,
    tag_ids: Option<Vec<String>>,
    draft_id: Option<String>,
    staged_image_ids: Option<Vec<String>>,
    retained_image_ids: Option<Vec<String>>,
) -> Result<lakex_core::QuickNoteWriteReceipt, String> {
    let mut body = body.unwrap_or_default();
    let existing = state.quick_store.as_ref().and_then(|store| store.read_quick_note(&id).ok()).map(|doc| {
        let mut values = existing_image_meta(&json!({ "content": doc.content }));
        if let Some(retained) = &retained_image_ids {
            values.retain(|image| retained.iter().any(|id| id == &image.id));
        }
        values
    }).unwrap_or(images);
    let staged = promote_staged_images(&state, draft_id.as_deref(), &id, staged_image_ids.as_deref().unwrap_or(&[]), &mut body)?;
    let mut images = existing;
    images.extend(staged);
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .update_quick_note(
            &id,
            &UpdateQuickNote {
                text: &text,
                body: if body.is_empty() { None } else { Some(&body) },
                images: &images,
                tag_ids: tag_ids.as_deref(),
            },
        )
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_quick_note_tags(
    state: State<'_, AppState>,
    id: String,
    tag_ids: Vec<String>,
) -> Result<lakex_core::TagLinksReceipt, String> {
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .set_quick_note_tags(&id, &tag_ids)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_note_tags(
    state: State<'_, AppState>,
    note_id: String,
    tag_ids: Vec<String>,
) -> Result<lakex_core::TagLinksReceipt, String> {
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .set_note_tags(&note_id, &tag_ids)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn list_quick_note_trash(state: State<'_, AppState>) -> Result<Vec<lakex_core::QuickNoteTrashItem>, String> {
    state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?.list_quick_note_trash().map_err(|error| error.to_string())
}

#[tauri::command]
fn read_quick_note_trash(state: State<'_, AppState>, id: String) -> Result<QuickNoteDocument, String> {
    state.quick_store.as_ref().ok_or_else(|| "小记库尚未创建".to_string())?.read_quick_note_trash(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn delete_quick_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?.delete_quick_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn restore_quick_note(state: State<'_, AppState>, id: String) -> Result<lakex_core::QuickNoteWriteReceipt, String> {
    state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?.restore_quick_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn purge_quick_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?.purge_quick_note(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn create_quick_note_tag(state: State<'_, AppState>, name: String) -> Result<QuickNoteTag, String> {
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .create_tag(&name)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn update_quick_note_tag(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<QuickNoteTag, String> {
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .update_tag(&id, &name)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn reorder_quick_note_tags(state: State<'_, AppState>, ids: Vec<String>) -> Result<Vec<QuickNoteTag>, String> {
    state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?.reorder_tags(&ids).map_err(|error| error.to_string())
}

#[tauri::command]
fn merge_quick_note_tags(state: State<'_, AppState>, source_id: String, target_id: String) -> Result<Value, String> {
    let (updated, failed) = state.quick_write.as_ref().ok_or_else(|| "小记写库尚未创建".to_string())?.merge_tags(&source_id, &target_id).map_err(|error| error.to_string())?;
    Ok(json!({ "updated": updated, "failed": failed }))
}

#[tauri::command]
fn delete_quick_note_tag(
    state: State<'_, AppState>,
    id: String,
) -> Result<lakex_core::DeleteTagOutcome, String> {
    state
        .quick_write
        .as_ref()
        .ok_or_else(|| "小记写库尚未创建".to_string())?
        .delete_tag(&id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn list_quick_notes(
    state: State<'_, AppState>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<QuickNoteListSummary>, String> {
    state
        .quick_store
        .as_ref()
        .ok_or_else(|| "小记库尚未创建".to_string())?
        .list_quick_notes(limit, offset)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn read_quick_note(state: State<'_, AppState>, id: String) -> Result<QuickNoteDocument, String> {
    let mut document = state
        .quick_store
        .as_ref()
        .ok_or_else(|| "小记库尚未创建".to_string())?
        .read_quick_note(&id)
        .map_err(|error| error.to_string())?;
    let tag_ids = document.tag_ids.clone();
    let tags = document.tags.clone();
    if let Some(Value::Object(content)) = document.content.as_mut() {
        content.insert("tagIds".to_string(), json!(tag_ids));
        content.insert("tags".to_string(), json!(tags));
        if let Some(Value::Array(images)) = content.get_mut("images") {
            for image in images {
                if let Some(Value::Object(image)) = Some(image) {
                    if let Some(filename) = image.get("filename").and_then(Value::as_str) {
                        image.insert(
                            "url".to_string(),
                            Value::String(format!(
                                "http://127.0.0.1:{}/quick-notes/{}/{}",
                                state.asset_port, id, filename
                            )),
                        );
                    }
                }
            }
        }
    }
    Ok(document)
}

#[tauri::command]
fn list_quick_note_tags(state: State<'_, AppState>) -> Result<Vec<QuickNoteTag>, String> {
    state
        .quick_store
        .as_ref()
        .ok_or_else(|| "小记库尚未创建".to_string())?
        .list_tags()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn list_tag_links(
    state: State<'_, AppState>,
    target_kind: Option<String>,
) -> Result<Vec<TagLink>, String> {
    state
        .quick_store
        .as_ref()
        .ok_or_else(|| "小记库尚未创建".to_string())?
        .list_tag_links(target_kind.as_deref().unwrap_or(TARGET_KIND_NOTE))
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn upload_resource(
    state: State<'_, AppState>,
    note_id: String,
    filename: String,
    bytes: Vec<u8>,
) -> Result<Value, String> {
    let saved = lakex_core::save_note_asset(&state.backend.asset_root(), &note_id, &filename, &bytes)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "url": format!("http://127.0.0.1:{}/{}/{}", state.asset_port, note_id, saved.filename),
        "resourceRef": saved.resource_ref,
        "filename": saved.filename,
        "mimeType": saved.mime_type,
        "size": saved.size,
    }))
}

#[tauri::command]
fn list_trash(state: State<'_, AppState>) -> Result<Vec<lakex_core::TrashItem>, String> {
    match &state.backend {
        Backend::Desktop(store) => store.list_trash().map_err(|error| error.to_string()),
        Backend::Mobile(_) => Err("移动端回收站尚未迁移".to_string()),
    }
}

#[tauri::command]
fn empty_trash(state: State<'_, AppState>) -> Result<lakex_core::EmptyTrashOutcome, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.empty_trash().map_err(|error| error.to_string())
}

#[tauri::command]
fn create_note(
    state: State<'_, AppState>,
    id: String,
    title: String,
    parent_id: Option<String>,
    kind: String,
    sort_order: Option<i64>,
) -> Result<TreeNode, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane
        .create_note(&CreateNote {
            id: &id,
            title: &title,
            parent_id: parent_id.as_deref(),
            kind: &kind,
            sort_order,
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn create_folder(
    state: State<'_, AppState>,
    id: String,
    title: String,
    parent_id: Option<String>,
    node_type: String,
    space: Option<String>,
    sort_order: Option<i64>,
) -> Result<TreeNode, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane
        .create_folder(&lakex_core::CreateFolder {
            id: &id,
            title: &title,
            parent_id: parent_id.as_deref(),
            node_type: &node_type,
            space: space.as_deref(),
            sort_order,
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn rename_tree_node(state: State<'_, AppState>, id: String, title: String) -> Result<TreeNode, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.rename_tree_node(&id, &title).map_err(|error| error.to_string())
}

#[tauri::command]
fn set_node_icon(state: State<'_, AppState>, id: String, icon: Option<String>) -> Result<TreeNode, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.set_node_icon(&id, icon.as_deref()).map_err(|error| error.to_string())
}

#[tauri::command]
fn move_tree_node(
    state: State<'_, AppState>,
    id: String,
    parent_id: Option<String>,
    sort_order: Option<i64>,
) -> Result<TreeNode, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane
        .move_tree_node(&id, parent_id.as_deref(), sort_order)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn soft_delete_tree_node(state: State<'_, AppState>, id: String) -> Result<lakex_core::TrashMoveOutcome, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.soft_delete_tree_node(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn restore_trash_node(state: State<'_, AppState>, id: String) -> Result<lakex_core::RestoreOutcome, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.restore_trash_node(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn purge_trash_node(state: State<'_, AppState>, id: String) -> Result<lakex_core::PurgeOutcome, String> {
    let store = state.backend.desktop_store()?;
    let mut plane = store.write_plane().map_err(|error| error.to_string())?;
    plane.purge_trash_node(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn note_paths(state: State<'_, AppState>, id: String) -> Result<NotePaths, String> {
    state.backend.note_paths(&id).map_err(|error| error.to_string())
}

#[tauri::command]
fn get_note_digest(state: State<'_, AppState>, id: String) -> Result<Option<Value>, String> {
    match state.backend.read_note(&id) {
        Ok(note) => Ok(Some(json!({
            "id": note.summary.id,
            "title": note.summary.title,
            "updatedAt": note.summary.updated_at,
            "deleted": note.summary.trashed_at.is_some(),
        }))),
        Err(lakex_core::StoreError::NotFound(_)) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn asset_port(state: State<'_, AppState>) -> u16 {
    state.asset_port
}

#[tauri::command]
fn smoke_report(state: State<'_, AppState>, payload: Value) -> Result<(), String> {
    let path = state.backend.asset_root().join("smoke-report.json");
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|error| error.to_string())?;
    std::fs::write(path, bytes).map_err(|error| error.to_string())
}

fn with_cors<R: Read>(mut response: tiny_http::Response<R>, headers: Vec<tiny_http::Header>) -> tiny_http::Response<R> {
    for header in headers {
        response = response.with_header(header);
    }
    response
}

fn query_value(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some(value) = pair.strip_prefix(&format!("{key}=")) {
            return Some(percent_encoding::percent_decode_str(value).decode_utf8_lossy().to_string());
        }
    }
    None
}

fn encode_png(bytes: &[u8]) -> Option<Vec<u8>> {
    let image = image::load_from_memory(bytes).ok()?;
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

fn thumbnail_png(bytes: &[u8], width: u32) -> Option<Vec<u8>> {
    let image = image::load_from_memory(bytes).ok()?;
    let resized = image.resize(width, u32::MAX, FilterType::Lanczos3);
    let mut out = Cursor::new(Vec::new());
    resized.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

fn serve_file(request: tiny_http::Request, root: &Path) {
    let raw_url = request.url().to_string();
    let (path, query) = raw_url.split_once('?').unwrap_or((&raw_url, ""));
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').filter(|part| !part.is_empty()).collect();
    let file_path = match segments.as_slice() {
        [note_id, filename] if !note_id.contains("..") && !filename.contains("..") => {
            assets_dir(root, note_id).join(filename)
        }
        ["quick-notes", "staging", id, filename] if !id.contains("..") && !filename.contains("..") => {
            root.join("quick-notes").join("staging").join(id).join(filename)
        }
        ["quick-notes", "assets", id, filename] if !id.contains("..") && !filename.contains("..") => {
            root.join("quick-notes").join("assets").join(id).join(filename)
        }
        ["quick-notes", id, filename] if !id.contains("..") && !filename.contains("..") => {
            root.join("quick-notes").join("assets").join(id).join(filename)
        }
        _ => {
            let _ = request.respond(tiny_http::Response::empty(404));
            return;
        }
    };
    let bytes = match fs::read(&file_path) {
        Ok(bytes) => bytes,
        Err(_) => {
            let _ = request.respond(tiny_http::Response::empty(404));
            return;
        }
    };
    let mime = mime_guess::from_path(&file_path)
        .first_or_octet_stream()
        .to_string();
    let ext = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let cors = vec![
        tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
        tiny_http::Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, HEAD, OPTIONS"[..]).unwrap(),
        tiny_http::Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"Range, Content-Type"[..]).unwrap(),
        tiny_http::Header::from_bytes(&b"Access-Control-Expose-Headers"[..], &b"Content-Length, Content-Range, Accept-Ranges"[..]).unwrap(),
    ];
    if request.method() == &tiny_http::Method::Options {
        let _ = request.respond(with_cors(tiny_http::Response::empty(204), cors));
        return;
    }
    if query.split('&').any(|part| part == "base64=1") {
        let (out_mime, out_bytes) = if ext == "webp" {
            match encode_png(&bytes) {
                Some(png) => ("image/png".to_string(), png),
                None => (mime.clone(), bytes.clone()),
            }
        } else {
            (mime.clone(), bytes.clone())
        };
        let body = format!("data:{out_mime};base64,{}", B64.encode(&out_bytes));
        let mut response = tiny_http::Response::from_data(body.into_bytes())
            .with_status_code(200)
            .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/plain; charset=utf-8"[..]).unwrap())
            .with_header(tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
        for header in cors {
            response = response.with_header(header);
        }
        let _ = request.respond(response);
        return;
    }
    if matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp") {
        if let Some(width) = query_value(query, "w").and_then(|value| value.parse::<u32>().ok()) {
            if width > 0 {
                if let Some(png) = thumbnail_png(&bytes, width) {
                    let mut response = tiny_http::Response::from_data(png)
                        .with_status_code(200)
                        .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"image/png"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
                    for header in cors {
                        response = response.with_header(header);
                    }
                    let _ = request.respond(response);
                    return;
                }
            }
        }
    }
    let total = bytes.len() as u64;
    let range = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Range"))
        .map(|header| header.value.as_str().to_string());
    if let Some(range) = range {
        if let Some(spec) = range.strip_prefix("bytes=") {
            let (start_s, end_s) = spec.split_once('-').unwrap_or(("", ""));
            let start = start_s.parse::<u64>().unwrap_or(0).min(total.saturating_sub(1));
            let end = end_s.parse::<u64>().unwrap_or(total.saturating_sub(1)).min(total.saturating_sub(1));
            if start <= end {
                let slice = bytes[start as usize..=end as usize].to_vec();
                let mut response = tiny_http::Response::from_data(slice)
                    .with_status_code(206)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap())
                    .with_header(tiny_http::Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap())
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Range"[..], format!("bytes {start}-{end}/{total}").as_bytes()).unwrap())
                    .with_header(tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
                for header in cors {
                    response = response.with_header(header);
                }
                let _ = request.respond(response);
                return;
            }
        }
    }
    let mut response = tiny_http::Response::from_data(bytes)
        .with_status_code(200)
        .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap())
        .with_header(tiny_http::Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap())
        .with_header(tiny_http::Header::from_bytes(&b"Content-Length"[..], total.to_string().as_bytes()).unwrap())
        .with_header(tiny_http::Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
    for header in cors {
        response = response.with_header(header);
    }
    let _ = request.respond(response);
}

fn start_asset_server(root: PathBuf, port: u16) {
    thread::spawn(move || match tiny_http::Server::http(("127.0.0.1", port)) {
        Ok(server) => {
            log::info!("asset server listening on http://127.0.0.1:{port}");
            for request in server.incoming_requests() {
                serve_file(request, &root);
            }
        }
        Err(error) => log::error!("asset server failed on {port}: {error}"),
    });
}

#[cfg(desktop)]
fn platform_data_root(_app: &tauri::AppHandle) -> PathBuf {
    default_data_root()
}

#[cfg(mobile)]
fn platform_data_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .expect("Android app data dir")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            list_tree_nodes,
            read_note,
            save_note,
            s3_probe,
            s3_roundtrip,
            search_notes,
            reorder_tree_nodes,
            sync_quick_note,
            set_note_locked,
            read_note_caches,
            update_note_caches,
            ensure_note_caches,
            note_info,
            rebuild_search_index,
            restore_missing_body_from_cloud,
            export_s3_config_file,
            import_s3_config_file,
            import_s3_config,
            s3_probe_target,
            run_s3_deep_cleanup,
            safe_mode_state,
            copy_safe_mode_diagnostics,
            get_sync_status,
            sync_pending_summary,
            get_trash_reminder,
            restore_missing_quick_note_from_text,
            scan_rebuild_candidates,
            rebuild_orphan_notes,
            download_remote_resource,
            write_batch_export_file,
            read_ink_page_svg,
            export_ink_page_svg,
            read_import_image,
            export_bitable_csv,
            export_usheet_xlsx,
            export_bitable_zip,
            export_notes_batch,
            export_table_csv,
            pick_import_csv,
            pick_markdown_files,
            pick_import_files,
            save_ink_page_png,
            board_materials,
            copy_note_assets,
            list_note_orphans,
            preview_note_orphan,
            clean_note_orphans,
            rename_asset_display,
            restore_missing_quick_note_from_cloud,
            prepare_cloud_restore,
            diary_open_date,
            diary_to_quick_note,
            convert_quick_note,
            ensure_trash_note_assets,
            copy_asset_image,
            save_asset_as,
            list_removed_assets,
            reveal_note_file,
            copy_asset_path,
            list_orphan_assets,
            delete_orphan_asset,
            clean_orphan_assets,
            read_orphan_preview,
            duplicate_notes,
            batch_notes,
            list_draft_journals,
            save_draft_journal,
            delete_draft_journal,
            pick_backup_dir,
            pick_restore_backup_dir,
            pick_backup_database,
            run_workspace_backup,
            portable_export_status,
            portable_export_pick_dir,
            portable_export_run,
            portable_import_pick_file,
            portable_import_run,
            export_note,
            pick_export_dir,
            open_export_dir,
            read_asset_preview,
            list_note_image_assets,
            open_attachment,
            show_attachment_in_folder,
            open_note_assets,
            reveal_data_folder,
            list_missing_quick_notes,
            purge_missing_quick_note,
            list_missing_bodies,
            purge_missing_body,
            run_data_health_check,
            pick_ai_local_files,
            ai_save_pasted_image,
            ai_writing_list,
            ai_writing_get,
            ai_writing_create,
            ai_writing_rename,
            ai_writing_composer,
            ai_writing_delete,
            ai_writing_append_message,
            ai_writing_update_message,
            ai_writing_delete_last_assistant,
            ai_chat,
            ai_cancel,
            ai_test_connection,
            ai_list_models,
            ai_get_settings,
            ai_save_settings,
            update_get_state,
            update_get_settings,
            update_set_settings,
            update_check,
            update_ignore_version,
            update_open_release_page,
            update_open_file,
            update_download,
            read_app_log,
            system_info,
            s3_sync,
            s3_publish_initial,
            s3_publish_local,
            s3_import_remote,
            s3_settings,
            set_s3_settings,
            test_s3_connection,
            list_sync_conflicts,
            ack_sync_conflicts,
            restore_sync_conflict,
            latest_backup_dir,
            restore_backup_dir,
            latest_backup,
            restore_backup,
            confirm_relaunch,
            run_backup_now,
            backup_usage,
            s3_gc_settings,
            set_s3_gc_settings,
            list_s3_gc_log,
            file_scan_settings,
            set_file_scan_settings,
            backup_settings,
            set_backup_settings,
            sync_settings,
            set_sync_settings,
            history_settings,
            set_history_settings,
            cleanup_history,
            last_history_cleanup,
            create_history_snapshot,
            restore_history,
            delete_history,
            list_note_history,
            preview_history_snapshot,
            get_history_stats,
            stage_quick_note_image,
            stage_quick_note_file,
            discard_staged_quick_note_image,
            discard_quick_note_draft,
            create_quick_note,
            update_quick_note,
            set_quick_note_tags,
            set_note_tags,
            list_quick_note_trash,
            read_quick_note_trash,
            delete_quick_note,
            restore_quick_note,
            purge_quick_note,
            create_quick_note_tag,
            update_quick_note_tag,
            reorder_quick_note_tags,
            merge_quick_note_tags,
            delete_quick_note_tag,
            list_quick_notes,
            read_quick_note,
            list_quick_note_tags,
            list_tag_links,
            upload_resource,
            list_trash,
            empty_trash,
            create_note,
            create_folder,
            rename_tree_node,
            set_node_icon,
            move_tree_node,
            soft_delete_tree_node,
            restore_trash_node,
            purge_trash_node,
            note_paths,
            get_note_digest,
            asset_port,
            smoke_report,
        ])
        .setup(|app| {
            let data_root = platform_data_root(app.handle());
            #[cfg(desktop)]
            let backend = Backend::open_desktop(&data_root).unwrap_or_else(|error| {
                panic!("无法打开数据目录 {}：{error}", data_root.display())
            });
            #[cfg(mobile)]
            let backend = Backend::open_mobile(&data_root).unwrap_or_else(|error| {
                panic!("无法打开移动数据目录 {}：{error}", data_root.display())
            });
            let port = std::env::var("LAKE_ASSET_PORT")
                .ok()
                .and_then(|value| value.parse::<u16>().ok())
                .unwrap_or(ASSET_PORT);
            start_asset_server(backend.asset_root(), port);
            let quick_store = QuickStore::open(&data_root).ok();
            let quick_write = QuickWriteStore::open(&data_root).ok();
            let search_store = SearchStore::open(&data_root).ok();
            app.manage(AppState { backend, asset_port: port, quick_store, quick_write, search_store, data_root: data_root.clone(), update_state: std::sync::Mutex::new(Value::Null), portable_last: std::sync::Mutex::new(None), sync_status: std::sync::Mutex::new(json!({ "phase": "idle", "message": "Tauri Rust 后端", "lastSyncedAt": null, "pendingChanges": 0 })), portable_import_file: std::sync::Mutex::new(None), ai_processes: std::sync::Mutex::new(std::collections::HashMap::new()) });
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            #[cfg(desktop)]
            {
                let settings = MenuItem::with_id(app, "settings", "设置…", true, Some("CmdOrCtrl+,"))?;
                let separator = PredefinedMenuItem::separator(app)?;
                let quit = PredefinedMenuItem::quit(app, Some("退出 LakexLocalNote"))?;
                let app_menu = Submenu::with_items(app, "LakexLocalNote", true, &[&settings, &separator, &quit])?;
                let menu = Menu::with_items(app, &[&app_menu])?;
                app.set_menu(menu)?;
                app.on_menu_event(|app, event| {
                    if event.id().as_ref() == "settings" {
                        let _ = app.emit("open-settings", ());
                    }
                });
            }
            #[cfg(desktop)]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_size(tauri::LogicalSize::new(1440.0, 900.0));
                let _ = window.set_position(tauri::LogicalPosition::new(80.0, 80.0));
                let _ = window.set_focus();
                #[cfg(debug_assertions)]
                #[cfg(debug_assertions)]
                if std::env::var("LLN_SMOKE").ok().as_deref() == Some("1") {
                    let probe = window.clone();
                    thread::spawn(move || {
                        thread::sleep(std::time::Duration::from_millis(2500));
                        let js = r#"(async function(){
  var out = {};
  try {
    var nb = await window.lakeNative.createNotebook('Smoke Notebook');
    out.notebook = nb;
    var note = await window.lakeNative.createNoteIn(nb.id, 'Smoke Note');
    out.created = note && { id: note.id, title: note.title, kind: note.kind };
    var before = await window.lakeNative.readNote(note.id);
    var saved = await window.lakeNative.saveNote(note.id, 'Smoke Note', before.content + '<p data-lake-id="smoke">SMOKE</p>', null, before.contentHash);
    out.saved = saved && saved.contentHash ? 'ok' : saved;
    var after = await window.lakeNative.readNote(note.id);
    out.contains = String(after.content).indexOf('SMOKE') >= 0;
    var renamed = await window.lakeNative.renameTreeNode(note.id, 'Smoke Renamed');
    out.renamed = renamed && renamed.title;
    await window.lakeNative.deleteTreeNode(note.id);
    var restored = await window.lakeNative.restoreTrash(note.id);
    out.restored = restored;
    var digest = await window.lakeNative.getNoteDigest(note.id);
    out.digest = digest;
    var quick = await window.lakeNative.createQuickNote({ text: 'Smoke Quick' });
    out.quickId = quick && quick.id;
    var quickRead = await window.lakeNative.readQuickNote(quick.id);
    out.quickText = quickRead && quickRead.content && quickRead.content.text;
    await window.lakeNative.updateQuickNote(quick.id, { text: 'Smoke Quick Updated' });
    var quickAfter = await window.lakeNative.readQuickNote(quick.id);
    out.quickUpdated = quickAfter && quickAfter.content && quickAfter.content.text;
    var quickList = await window.lakeNative.listQuickNotes();
    out.quickListed = Array.isArray(quickList) && quickList.some(function(item){ return item.id === quick.id; });
    try {
      var staged = await window.lakeNative.stageQuickNoteImage('smoke-draft', { bytes: [137,80,78,71,13,10,26,10], filename: 'smoke.png' });
      out.staged = staged;
      var withImage = await window.lakeNative.createQuickNote({ text: 'stage', body: '<p><img src="' + staged.url + '"/></p>', draftId: 'smoke-draft', stagedImageIds: [staged.id] });
      out.stagedQuickId = withImage.id;
      out.stagedImages = withImage.content && withImage.content.images;
    } catch (error) { out.stageError = String(error); }
    try {
      var conv = await window.lakeNative.aiWritingCreate({ mode: 'chat', title: 'Smoke AI' });
      var msg = await window.lakeNative.aiWritingAppendMessage({ conversationId: conv.id, role: 'user', content: 'hello' });
      var detail = await window.lakeNative.aiWritingGet(conv.id);
      out.aiWriting = { conv: conv.id, msg: msg.id, messages: detail && detail.messages.length };
    } catch (error) { out.aiWritingError = String(error); }
    try { out.duplicated = await window.lakeNative.duplicateNotes([note.id]); } catch (error) { out.duplicateError = String(error); }
    try { out.exported = await window.lakeNative.exportNote(note.id, 'markdown'); } catch (error) { out.exportError = String(error); }
    try {
      var nodes = await window.lakeNative.listTreeNodes();
      var sheetNode = nodes.find(function(item){ return item.kind === 'usheet'; });
      if (sheetNode) out.tableCsv = await window.lakeNative.exportTableCsv(sheetNode.id);
    } catch (error) { out.tableCsvError = String(error); }
    try { out.backup = await window.lakeNative.runBackupNow(); } catch (error) { out.backupError = String(error); }
    try { out.portable = await window.lakeNative.portableExportRun(); } catch (error) { out.portableError = String(error); }
    try { out.portableImport = await window.lakeNative.portableImportRun(); } catch (error) { out.portableImportError = String(error); }
    try { out.s3 = await window.__TAURI__.core.invoke('s3_probe'); } catch (error) { out.s3Error = String(error); }
    try { out.gcDryRun = await window.lakeNative.runS3DeepCleanup(true, false); } catch (error) { out.gcDryRunError = String(error); }
    try { out.s3Test = await window.__TAURI__.core.invoke('test_s3_connection'); } catch (error) { out.s3TestError = String(error); }
    try { out.imported = await window.__TAURI__.core.invoke('s3_import_remote', { limit: 5 }); } catch (error) { out.importError = String(error); }
    try { out.published = await window.__TAURI__.core.invoke('s3_publish_local'); } catch (error) { out.publishError = String(error); }
    try { out.initialPublish = await window.__TAURI__.core.invoke('s3_publish_initial', { testPrefix: true }); } catch (error) { out.initialPublishError = String(error); }

    try { out.s3Roundtrip = await window.__TAURI__.core.invoke('s3_roundtrip'); } catch (error) { out.s3RoundtripError = String(error); }
  } catch (error) {
    out.error = String(error && error.stack || error);
  }
  try { await window.__TAURI__.core.invoke('smoke_report', { payload: out }); } catch (error) {}
})();"#;
                        let _ = probe.eval(js);
                    });
                }
                #[cfg(debug_assertions)]
                if let Ok(title) = std::env::var("LLN_OPEN_TITLE") {
                    let probe = window.clone();
                    thread::spawn(move || {
                        thread::sleep(std::time::Duration::from_millis(1800));
                        let literal = serde_json::to_string(&title).unwrap_or_else(|_| "\"\"".to_string());
                        let js = format!(
                            "(function(){{var rows=Array.prototype.slice.call(document.querySelectorAll('[data-tree-node-id]'));var row=rows.find(function(x){{return (x.innerText||'').indexOf({literal})>=0;}});if(row){{row.click();return 'clicked';}}return 'not-found';}})()"
                        );
                        let _ = probe.eval(js);
                    });
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Lakex Tauri");
}
#[cfg(test)]
mod tests {
    use super::*;
    use lakex_core::{NoteDocument, NoteSummary};

    fn note(title: &str, content: &str) -> NoteDocument {
        NoteDocument {
            summary: NoteSummary {
                id: "n1".to_string(), title: title.to_string(), parent_id: None, sort_order: 0,
                updated_at: "2026-01-01T00:00:00.000Z".to_string(), is_purged: None, cloud_deleted: None,
                is_dirty: None, is_conflict: false, is_edit_locked: None, edit_locked_at: None,
                kind: Some("bitable".to_string()), trashed_at: None,
            },
            content: content.to_string(), content_hash: None, body_missing: None,
        }
    }

    #[test]
    fn safe_export_name_removes_separators() {
        assert_eq!(safe_export_name("a/b:c"), "a_b_c");
        assert_eq!(safe_export_name("   "), "untitled");
    }

    #[test]
    fn bitable_csv_contains_header_and_values() {
        let body = serde_json::json!({ "tables": [{ "name": "T", "fields": [{ "id": "f1", "name": "文本" }], "records": [{ "values": { "f1": "abc" } }] }] }).to_string();
        let (csv, table, rows) = bitable_csv_string(&note("标题", &body)).unwrap();
        assert_eq!(table, "T");
        assert_eq!(rows, 1);
        assert!(csv.starts_with('\u{feff}'));
        assert!(csv.contains("文本"));
        assert!(csv.contains("abc"));
    }

    #[test]
    fn ink_svg_contains_stroke_and_text() {
        let body = serde_json::json!({ "pages": [{ "id": "p1", "width": 100, "height": 50, "background": { "color": "#fff" }, "strokes": [{ "color": "#000", "width": 1, "points": [{ "x": 0, "y": 0 }, { "x": 10, "y": 10 }] }], "texts": [{ "x": 1, "y": 2, "text": "hi", "fontSize": 12, "color": "#111" }] }] }).to_string();
        let document = NoteDocument { summary: NoteSummary { kind: Some("ink".to_string()), ..note("标题", &body).summary }, content: body, content_hash: None, body_missing: None };
        let svg = build_ink_svg(&document, &[], Path::new("/nonexistent")).unwrap();
        assert_eq!(svg["width"], serde_json::json!(100.0));
        assert_eq!(svg["height"], serde_json::json!(50.0));
        assert!(svg["svg"].as_str().unwrap().contains("<path"));
        assert!(svg["svg"].as_str().unwrap().contains("hi"));
    }
    #[test]
    fn ink_svg_embeds_local_asset_as_data_url() {
        let root = std::env::temp_dir().join(format!("lln-ink-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = assets_dir(&root, "ink-note");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("pic.png"), b"abc").unwrap();
        let body = serde_json::json!({ "pages": [{ "id": "p1", "width": 100, "height": 50, "background": { "color": "#fff" }, "images": [{ "url": "http://127.0.0.1:19876/ink-note/pic.png", "x": 1, "y": 2, "width": 10, "height": 10, "rotation": 90 }] }] }).to_string();
        let document = NoteDocument { summary: NoteSummary { kind: Some("ink".to_string()), ..note("标题", &body).summary }, content: body, content_hash: None, body_missing: None };
        let svg = build_ink_svg(&document, &[], &root).unwrap();
        assert!(svg["svg"].as_str().unwrap().contains("data:image/png;base64,YWJj"));
        assert!(svg["svg"].as_str().unwrap().contains("rotate(90 6 7)"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ink_svg_embeds_background_image() {
        let root = std::env::temp_dir().join(format!("lln-ink-bg-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = assets_dir(&root, "ink-note");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("bg.png"), b"bg").unwrap();
        let body = serde_json::json!({ "pages": [{ "id": "p1", "width": 100, "height": 50, "background": { "color": "#fff" }, "backgroundImage": { "url": "http://127.0.0.1:19876/ink-note/bg.png", "fit": "cover", "opacity": 0.5 } }] }).to_string();
        let document = NoteDocument { summary: NoteSummary { kind: Some("ink".to_string()), ..note("标题", &body).summary }, content: body, content_hash: None, body_missing: None };
        let svg = build_ink_svg(&document, &[], &root).unwrap();
        let text = svg["svg"].as_str().unwrap();
        assert!(text.contains("data:image/png;base64,Ymc="));
        assert!(text.contains("xMidYMid slice"));
        assert_eq!(svg["imageCount"], serde_json::json!(1));
        let _ = std::fs::remove_dir_all(&root);
    }

}
