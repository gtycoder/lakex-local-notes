/**
 * Tauri desktop adapter. This is the only renderer file allowed to call Tauri invoke.
 * UI and features must keep using src/lib/native.ts (the anti-corruption layer).
 */
type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriGlobal {
  core?: { invoke?: Invoke };
  event?: { listen?: (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void> };
  app?: {
    onBackButtonPress?: (handler: () => void) => Promise<{ unregister?: () => Promise<unknown> | unknown }>;
    exit?: (code?: number) => Promise<unknown>;
  };
}

const ASSET_PORT = 19876;

function tauri(): TauriGlobal | undefined {
  return (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
}

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const fn = tauri()?.core?.invoke;
  if (!fn) return Promise.reject(new Error("Tauri invoke 不可用"));
  return fn(command, args) as Promise<T>;
}

function listen(event: string, handler: (payload: unknown) => void): () => void {
  const fn = tauri()?.event?.listen;
  if (!fn) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void fn(event, (message) => { if (!disposed) handler(message.payload); }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

import "./mobile.css";

const noopSubscription = () => () => {};


async function createKindIn(parentId: string | null, title: string, kind: string, afterSortOrder?: number) {
  const id = crypto.randomUUID();
  await invoke("create_note", { id, title, parentId, kind, sortOrder: afterSortOrder ?? null });
  return invoke("read_note", { id });
}

const base: Record<string, unknown> = {
  assetPort: ASSET_PORT,
  capabilities: { webClient: false, remoteAssetDownload: false, nativeUpdate: false, safeMode: false },
  bootstrap: () => invoke("bootstrap"),
  listTreeNodes: () => invoke("list_tree_nodes"),
  readNote: (id: string) => invoke("read_note", { id }),
  noteBodyMissing: async (id: string) => {
    const note = await invoke<{ bodyMissing?: boolean }>("read_note", { id });
    return note.bodyMissing === true;
  },
  getNoteDigest: (id: string) => invoke("get_note_digest", { id }).then((value) => value ?? null),
  notePaths: (id: string) => invoke("note_paths", { id }),
  uploadResource: (input: { bytes: Uint8Array; filename: string }, noteId: string) =>
    invoke("upload_resource", { noteId, filename: input.filename, bytes: Array.from(input.bytes) }),
  createNote: async (title: string) => {
    const id = crypto.randomUUID();
    await invoke("create_note", { id, title, parentId: null, kind: "doc", sortOrder: null });
    return invoke("read_note", { id });
  },
  createNoteIn: async (parentId: string | null, title: string, _position?: unknown, afterSortOrder?: number) => {
    const id = crypto.randomUUID();
    await invoke("create_note", { id, title, parentId, kind: "doc", sortOrder: afterSortOrder ?? null });
    return invoke("read_note", { id });
  },
  createUsheetIn: (parentId: string | null, title: string, _position?: unknown, afterSortOrder?: number) =>
    createKindIn(parentId, title, "usheet", afterSortOrder),
  createBitableIn: (parentId: string | null, title: string, _position?: unknown, afterSortOrder?: number) =>
    createKindIn(parentId, title, "bitable", afterSortOrder),
  createBoardIn: (parentId: string | null, title: string, _position?: unknown, afterSortOrder?: number) =>
    createKindIn(parentId, title, "board", afterSortOrder),
  createInkIn: (parentId: string | null, title: string, _position?: unknown, afterSortOrder?: number) =>
    createKindIn(parentId, title, "ink", afterSortOrder),
  createNotebook: async (title: string, space?: "diary" | null) => {
    const id = crypto.randomUUID();
    return invoke("create_folder", { id, title, parentId: null, nodeType: "notebook", space: space ?? null, sortOrder: null });
  },
  createGroup: async (parentId: string, title: string, _position?: unknown, afterSortOrder?: number) => {
    const id = crypto.randomUUID();
    return invoke("create_folder", { id, title, parentId, nodeType: "group", space: null, sortOrder: afterSortOrder ?? null });
  },
  renameTreeNode: (id: string, title: string) => invoke("rename_tree_node", { id, title }),
  setNodeIcon: (id: string, icon: string | null) => invoke("set_node_icon", { id, icon }),
  moveTreeNode: (id: string, parentId: string | null, sortOrder: number) =>
    invoke("move_tree_node", { id, parentId, sortOrder }),
  deleteTreeNode: async (id: string) => { await invoke("soft_delete_tree_node", { id }); },
  deleteNote: async (id: string) => { await invoke("soft_delete_tree_node", { id }); },
  getNotePaths: (id: string) => invoke("note_paths", { id }),
  getNoteInfo: (id: string) => invoke("note_info", { id }),
  readNoteCaches: (id: string) => invoke("read_note_caches", { id }),
  listDraftJournals: () => invoke("list_draft_journals"),
  saveDraftJournal: (entry: unknown) => invoke("save_draft_journal", { entry }),
  deleteDraftJournal: (noteId: string) => invoke("delete_draft_journal", { noteId }),
  updateNoteCaches: (id: string, markdown: string | null, plain: string | null) => invoke("update_note_caches", { id, markdown, plain }),
  ensureNoteCaches: (id: string, lakeContent?: string) => invoke("ensure_note_caches", { id, lakeContent: lakeContent ?? null }),
  setNoteLocked: (id: string, locked: boolean) => invoke("set_note_locked", { id, locked }),
  reorderTreeNodes: (parentId: string | null, orderedIds: string[]) => invoke("reorder_tree_nodes", { parentId, orderedIds }),
  syncQuickNote: (id: string) => invoke("sync_quick_note", { id }),
  listNoteSummaries: async () => (await invoke<{ notes: unknown[] }>("bootstrap")).notes,
  moveTreeNodeOrdered: (id: string, parentId: string | null, sortOrder: number) =>
    invoke("move_tree_node", { id, parentId, sortOrder }),
  listSyncConflicts: () => invoke("list_sync_conflicts"),
  ackSyncConflicts: (ids?: string[]) => invoke("ack_sync_conflicts", { ids: ids ?? null }),
  restoreSyncConflict: (id: string) => invoke("restore_sync_conflict", { id }),
  searchNotes: (query: string, limit?: number) => invoke("search_notes", { query, limit: limit ?? null }),
  rebuildSearchIndex: () => invoke("rebuild_search_index"),
  listTrash: () => invoke("list_trash"),
  emptyTrash: () => invoke("empty_trash"),
  listNoteHistory: (noteId: string) => invoke("list_note_history", { noteId }),
  cleanupHistory: () => invoke("cleanup_history"),
  getLastHistoryCleanup: () => invoke("last_history_cleanup"),
  getHistorySettings: () => invoke("history_settings"),
  saveHistorySettings: (settings: unknown) => invoke("set_history_settings", { settings }),
  createHistorySnapshot: (noteId: string, _content?: string, _force?: boolean) => invoke("create_history_snapshot", { noteId, protectedDays: null }),
  restoreHistory: (historyId: number) => invoke("restore_history", { historyId }),
  deleteHistory: (historyId: number) => invoke("delete_history", { historyId }),
  getHistoryStats: () => invoke("get_history_stats"),
  previewHistorySnapshot: async (historyId: number) => {
    const snapshot = await invoke<{ kind: string; content: string; createdAt: string; contentHash: string } | null>("preview_history_snapshot", { historyId });
    if (!snapshot) return null;
    return { kind: snapshot.kind, plain: snapshot.content, html: snapshot.content, createdAt: snapshot.createdAt, contentHash: snapshot.contentHash };
  },
  restoreTrash: async (id: string) => {
    const outcome = await invoke<{ nodeId: string; parentId: string | null; parentTitle: string; fellBack: boolean }>("restore_trash_node", { id });
    return { parentId: outcome.parentId, parentTitle: outcome.parentTitle, fellBack: outcome.fellBack };
  },
  purgeTrash: async (id: string) => { await invoke("purge_trash_node", { id }); },
  saveNote: (id: string, title: string, content: string, caches?: unknown, baseHash?: string) =>
    invoke("save_note", { id, title, content, caches: caches ?? null, baseHash: baseHash ?? null }),
  getS3GcSettings: () => invoke("s3_gc_settings"),
  saveS3GcSettings: (settings: unknown) => invoke("set_s3_gc_settings", { settings }),
  listS3GcLog: () => invoke("list_s3_gc_log"),
  getFileScanSettings: () => invoke("file_scan_settings"),
  saveFileScanSettings: (settings: unknown) => invoke("set_file_scan_settings", { settings }),
  getBackupSettings: () => invoke("backup_settings"),
  pickBackupDatabase: () => invoke("pick_backup_database"),
  restoreWorkspaceFromBackup: (filePath: string) => invoke("restore_backup", { filePath }),
  pickRestoreBackupDir: () => invoke("pick_restore_backup_dir"),
  restoreWorkspaceFromBackupDir: (dir: string) => invoke("restore_backup_dir", { dir }),
  confirmRelaunch: () => invoke("confirm_relaunch"),
  runBackupNow: () => invoke("run_backup_now"),
  getBackupUsage: async () => {
    const value = await invoke<{ newestAt?: string | null; latestAt?: string | null; oldestAt?: string | null; warnings?: string[] }>("backup_usage");
    return { ...value, newestAt: value.newestAt ?? value.latestAt ?? null, oldestAt: value.oldestAt ?? null, warnings: value.warnings ?? [] };
  },
  saveBackupSettings: (settings: unknown) => invoke("set_backup_settings", { settings }),
  getSyncSettings: () => invoke("sync_settings"),
  saveSyncSettings: (settings: unknown) => invoke("set_sync_settings", { settings }),
  getSystemInfo: () => invoke("system_info"),
  readAppLog: (opts: unknown) => invoke("read_app_log", { opts }),
  pickAiLocalFiles: () => invoke("pick_ai_local_files"),
  aiSavePastedImage: (bytes: Uint8Array | number[], mimeType: string, name?: string) => invoke("ai_save_pasted_image", { bytes: Array.from(bytes), mimeType, name: name ?? null }),
  aiWritingList: () => invoke("ai_writing_list"),
  aiWritingGet: (id: string) => invoke("ai_writing_get", { id }),
  aiWritingCreate: (input: unknown) => invoke("ai_writing_create", { input }),
  aiWritingRename: (id: string, title: string) => invoke("ai_writing_rename", { id, title }),
  aiWritingComposer: (id: string, patch: unknown) => invoke("ai_writing_composer", { id, patch }),
  aiWritingDelete: (id: string) => invoke("ai_writing_delete", { id }),
  aiWritingAppendMessage: (input: unknown) => invoke("ai_writing_append_message", { input }),
  aiWritingUpdateMessage: (id: string, patch: unknown) => invoke("ai_writing_update_message", { id, patch }),
  aiWritingDeleteLastAssistant: (conversationId: string) => invoke("ai_writing_delete_last_assistant", { conversationId }),
  aiChat: (requestId: string, messages: unknown[], options?: unknown) => invoke("ai_chat", { requestId, messages, options: options ?? null }),
  aiCancel: (requestId: string) => invoke("ai_cancel", { requestId }),
  aiTestConnection: (draft?: unknown) => invoke("ai_test_connection", { draft: draft ?? null }),
  aiListModels: (draft?: unknown) => invoke("ai_list_models", { draft: draft ?? null }),
  onAiStream: (callback: (value: unknown) => void) => listen("ai-stream", callback),
  aiGetSettings: () => invoke("ai_get_settings"),
  aiSaveSettings: (patch: unknown) => invoke("ai_save_settings", { patch }),
  exportNotesBatch: (payload: unknown) => invoke("export_notes_batch", { payload }),
  exportBitableCsv: (id: string, baseDir?: string) => invoke("export_bitable_csv", { id, baseDir: baseDir ?? null }),
  exportBitableZip: (id: string, baseDir?: string) => invoke("export_bitable_zip", { id, baseDir: baseDir ?? null }),
  exportUsheetXlsx: (id: string, baseDir?: string) => invoke("export_usheet_xlsx", { id, baseDir: baseDir ?? null }),
  exportTableCsv: (id: string, baseDir?: string, sheetId?: string) => invoke("export_table_csv", { id, baseDir: baseDir ?? null, sheetId: sheetId ?? null }),
  pickImportCsv: () => invoke("pick_import_csv"),
  pickMarkdownFiles: () => invoke("pick_markdown_files"),
  pickImportFiles: (kind?: string) => invoke("pick_import_files", { kind: kind ?? null }),
  readImportImage: async (filePath: string) => { const result = await invoke<{ bytes: number[]; mimeType: string; filename: string }>("read_import_image", { filePath }); return { bytes: new Uint8Array(result.bytes), mimeType: result.mimeType, filename: result.filename }; },
  readInkPageSvg: (id: string, pageIds: string[]) => invoke("read_ink_page_svg", { id, pageIds }),
  exportInkPageSvg: (id: string, pageIds: string[], baseDir?: string) => invoke("export_ink_page_svg", { id, pageIds, baseDir: baseDir ?? null }),
  pickBackupDir: () => invoke("pick_backup_dir"),
  runWorkspaceBackup: (dir: string) => invoke("run_workspace_backup", { dir }),
  portableExportStatus: () => invoke("portable_export_status"),
  portableExportPickDir: () => invoke("portable_export_pick_dir"),
  portableExportRun: () => invoke("portable_export_run"),
  portableImportPickFile: () => invoke("portable_import_pick_file"),
  portableImportRun: () => invoke("portable_import_run"),
  onPortableExportProgress: (callback: (value: unknown) => void) => listen("portable-export-progress", callback),
  updateGetState: () => invoke("update_get_state"),
  updateCheck: () => invoke("update_check"),
  updateDownload: () => invoke("update_download"),
  updateOpenFile: () => invoke("update_open_file"),
  updateOpenReleasePage: () => invoke("update_open_release_page"),
  updateGetSettings: () => invoke("update_get_settings"),
  updateSetSettings: (patch: unknown) => invoke("update_set_settings", { patch }),
  updateIgnoreVersion: (version: string) => invoke("update_ignore_version", { version }),
  onUpdateState: (callback: (value: unknown) => void) => listen("update-state", callback),
  runDataHealthCheck: () => invoke("run_data_health_check"),
  listMissingBodies: () => invoke("list_missing_bodies"),
  listMissingQuickNotes: () => invoke("list_missing_quick_notes"),
  scanRebuildCandidates: () => invoke("scan_rebuild_candidates"),
  rebuildOrphanNotes: (ids: string[]) => invoke("rebuild_orphan_notes", { ids }),
  downloadRemoteResource: (url: string, noteId: string, limits?: unknown) => invoke("download_remote_resource", { url, noteId, limits: limits ?? null }),
  writeBatchExportFile: (payload: unknown) => invoke("write_batch_export_file", { payload }),
  saveInkPagePng: (baseDir: string | undefined, title: string, bytes: Uint8Array | number[]) => invoke("save_ink_page_png", { baseDir: baseDir ?? null, title, bytes: Array.from(bytes) }),
  boardMaterials: (request: unknown) => invoke("board_materials", { request }),
  copyNoteAssets: (request: unknown) => invoke("copy_note_assets", { request }),
  listNoteOrphans: (noteId: string) => invoke("list_note_orphans", { noteId }),
  previewNoteOrphan: (noteId: string, filename: string) => invoke("preview_note_orphan", { noteId, filename }),
  cleanNoteOrphans: (noteId: string, filenames?: string[]) => invoke("clean_note_orphans", { noteId, filenames: filenames ?? null }),
  listOrphanAssets: () => invoke("list_orphan_assets"),
  deleteOrphanAsset: (id: number) => invoke("delete_orphan_asset", { id }),
  cleanOrphanAssets: () => invoke("clean_orphan_assets"),
  readOrphanPreview: (id: number) => invoke("read_orphan_preview", { id }),
  duplicateNotes: (ids: string[]) => invoke("duplicate_notes", { ids }),
  cancelDuplicateNotes: async () => true,
  onDuplicateProgress: () => () => undefined,
  batchNotes: (payload: unknown) => invoke("batch_notes", { payload }),
  exportNote: (id: string, format: "markdown" | "html" | "pdf" | "docx", baseDir?: string) => invoke("export_note", { id, format, baseDir: baseDir ?? null }),
  pickExportDir: () => invoke("pick_export_dir"),
  openExportDir: () => invoke("open_export_dir"),
  readAssetPreview: (noteId: string, filename: string) => invoke("read_asset_preview", { noteId, filename }),
  listNoteImageAssets: (noteId: string) => invoke("list_note_image_assets", { noteId }),
  openAttachment: async (noteId: string, filename: string) => { try { await invoke("open_attachment", { noteId, filename }); return { ok: true }; } catch (error) { return { ok: false, error: String(error) }; } },
  showAttachmentInFolder: async (noteId: string, filename: string) => { await invoke("show_attachment_in_folder", { noteId, filename }); return { ok: true }; },
  openNoteAssets: async (noteId: string) => { try { await invoke("open_note_assets", { noteId }); return { ok: true }; } catch (error) { return { ok: false, error: String(error) }; } },
  revealNoteFile: (id: string) => invoke("reveal_note_file", { id }),
  copyAssetPath: (noteId: string, filename: string) => invoke("copy_asset_path", { noteId, filename }),
  renameAssetDisplay: (noteId: string, filename: string, newName: string) => invoke("rename_asset_display", { noteId, filename, newName }),
  restoreMissingQuickNoteFromCloud: (id: string) => invoke("restore_missing_quick_note_from_cloud", { id }),
  prepareCloudRestore: () => invoke("prepare_cloud_restore"),
  diaryOpenDate: (dateKey: string, mode?: string) => invoke("diary_open_date", { dateKey, mode: mode ?? null }),
  diaryToQuickNote: (noteId: string) => invoke("diary_to_quick_note", { noteId }),
  convertQuickNote: (quickNoteId: string, notebookId: string) => invoke("convert_quick_note", { quickNoteId, notebookId }),
  ensureTrashNoteAssets: (id: string) => invoke("ensure_trash_note_assets", { id }),
  copyAssetImage: (noteId: string, filename: string) => invoke("copy_asset_image", { noteId, filename }),
  saveAssetAs: (noteId: string, filename: string, suggestedName?: string) => invoke("save_asset_as", { noteId, filename, suggestedName: suggestedName ?? null }),
  listRemovedAssets: () => invoke("list_removed_assets"),
  getSyncPendingSummary: () => invoke("sync_pending_summary"),
  getTrashReminder: () => invoke("get_trash_reminder"),
  exportS3ConfigFile: () => invoke("export_s3_config_file"),
  importS3ConfigFile: () => invoke("import_s3_config_file"),
  importS3Config: (code: string) => invoke("import_s3_config", { code }),
  s3ProbeTarget: () => invoke("s3_probe_target"),
  runS3DeepCleanup: (dryRun: boolean, ignoreRetention = false) => invoke("run_s3_deep_cleanup", { dryRun, ignoreRetention }),
  revealDataFolder: (kind: string) => invoke("reveal_data_folder", { kind }),
  purgeMissingQuickNote: (id: string) => invoke("purge_missing_quick_note", { id }),
  restoreMissingQuickNoteFromText: (id: string) => invoke("restore_missing_quick_note_from_text", { id }),
  purgeMissingBody: (noteId: string) => invoke("purge_missing_body", { noteId }),
  restoreMissingBodyFromCloud: (noteId: string) => invoke("restore_missing_body_from_cloud", { noteId }),
  getS3Settings: () => invoke("s3_settings"),
  saveS3Settings: (settings: unknown) => invoke("set_s3_settings", { settings }),
  testS3Connection: () => invoke("test_s3_connection"),
  getSyncStatus: () => invoke("get_sync_status"),
  syncNow: async () => {
    const started = Date.now();
    try {
      const result = await invoke<{
        merge?: { foldersInserted?: number; foldersUpdated?: number; notesInserted?: number; notesUpdated?: number; notesKept?: number; skipped?: number } | null;
        publish?: { notes?: number; folders?: number; bodies?: number; assets?: number; quickNotes?: number; quickAssets?: number } | null;
        generation?: number;
      }>("s3_sync", { testPrefix: null });
      const merge = result.merge ?? {};
      const publish = result.publish ?? {};
      return {
        uploaded: (publish.notes ?? 0) + (publish.quickNotes ?? 0),
        downloaded: (merge.notesInserted ?? 0) + (merge.notesUpdated ?? 0),
        conflicts: 0,
        pendingDeletes: 0,
        manifestId: String(result.generation ?? 1),
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        foldersUploaded: publish.folders ?? 0,
        foldersDownloaded: (merge.foldersInserted ?? 0) + (merge.foldersUpdated ?? 0),
        uploadedDocuments: publish.notes ?? 0,
        downloadedDocuments: (merge.notesInserted ?? 0) + (merge.notesUpdated ?? 0),
        uploadedQuickNotes: publish.quickNotes ?? 0,
        warnings: [],
      };
    } catch (error) {
      return {
        uploaded: 0,
        downloaded: 0,
        conflicts: 0,
        pendingDeletes: 0,
        manifestId: "",
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        warnings: [String(error)],
      };
    }
  },
  listQuickNotes: () => invoke("list_quick_notes", { limit: null, offset: null }),
  readQuickNote: (id: string) => invoke("read_quick_note", { id }),
  listQuickNoteTags: () => invoke("list_quick_note_tags"),
  listQuickNoteTrash: () => invoke("list_quick_note_trash"),
  readTrashQuickNote: (id: string) => invoke("read_quick_note_trash", { id }),
  createQuickNote: async (input: { text: string; body?: string; draftId?: string; stagedImageIds?: string[] }) => {
    const id = crypto.randomUUID();
    await invoke("create_quick_note", { id, text: input.text, body: input.body ?? null, images: [], tagIds: [], draftId: input.draftId ?? null, stagedImageIds: input.stagedImageIds ?? [] });
    return invoke("read_quick_note", { id });
  },
  updateQuickNote: async (id: string, input: { text: string; body?: string; draftId?: string; stagedImageIds?: string[]; retainedImageIds?: string[] }) => {
    await invoke("update_quick_note", { id, text: input.text, body: input.body ?? null, images: [], tagIds: null, draftId: input.draftId ?? null, stagedImageIds: input.stagedImageIds ?? [], retainedImageIds: input.retainedImageIds ?? null });
    return invoke("read_quick_note", { id });
  },
  stageQuickNoteImage: (draftId: string, input: { bytes: Uint8Array | number[]; filename: string }) => invoke("stage_quick_note_image", { draftId, bytes: Array.from(input.bytes), filename: input.filename }),
  stageQuickNoteFile: (draftId: string, input: { bytes: Uint8Array | number[]; filename: string }) => invoke("stage_quick_note_file", { draftId, bytes: Array.from(input.bytes), filename: input.filename }),
  discardStagedQuickNoteImage: (draftId: string, id: string) => invoke("discard_staged_quick_note_image", { draftId, id }),
  discardQuickNoteDraft: (draftId: string) => invoke("discard_quick_note_draft", { draftId }),
  deleteQuickNote: (id: string) => invoke("delete_quick_note", { id }),
  restoreQuickNote: async (id: string) => {
    await invoke("restore_quick_note", { id });
    return invoke("read_quick_note", { id });
  },
  purgeQuickNote: (id: string) => invoke("purge_quick_note", { id }),
  setQuickNoteTags: async (id: string, tagIds: string[]) => {
    await invoke("set_quick_note_tags", { id, tagIds });
    return invoke("read_quick_note", { id });
  },
  setNoteTags: (noteId: string, tagIds: string[]) => invoke("set_note_tags", { noteId, tagIds }),
  createQuickNoteTag: (name: string) => invoke("create_quick_note_tag", { name }),
  updateQuickNoteTag: (id: string, patch: { name?: string }) => invoke("update_quick_note_tag", { id, name: patch.name ?? "" }),
  reorderQuickNoteTags: (ids: string[]) => invoke("reorder_quick_note_tags", { ids }),
  mergeQuickNoteTags: (sourceId: string, targetId: string) => invoke("merge_quick_note_tags", { sourceId, targetId }),
  deleteQuickNoteTag: async (id: string) => {
    const result = await invoke<{ removedLinks: number }>("delete_quick_note_tag", { id });
    return { updated: result.removedLinks, failed: 0 };
  },
  getSafeModeState: () => invoke("safe_mode_state"),
  getWebStatus: async () => ({ enabled: false, port: 0, url: "" }),
  setWebEnabled: async () => ({ enabled: false, port: 0, url: "" }),
  openWebClient: async () => ({ ok: false, reason: "Tauri 桌面版暂未提供浏览器端" }),
  exitSafeMode: async () => ({ ok: true, state: { active: false } }),
  copySafeModeDiagnostics: () => invoke("copy_safe_mode_diagnostics"),
  listNoteTagLinks: async () => {
    const links = await invoke<Array<{ targetId: string; tagId: string; position: number }>>("list_tag_links", { targetKind: "note" });
    const out: Record<string, string[]> = {};
    for (const link of [...links].sort((a, b) => a.position - b.position)) {
      (out[link.targetId] ??= []).push(link.tagId);
    }
    return out;
  },
  onSyncProgress: (callback: (value: unknown) => void) => listen("sync-progress", callback),
  onPendingSummaryChanged: (callback: (value: unknown) => void) => listen("pending-summary-changed", callback),
  onLibraryChanged: (callback: (value: unknown) => void) => listen("library-changed", callback),
  onNoteBodyChanged: (callback: (value: unknown) => void) => listen("note-body-changed", callback),
  onOpenSettings: (callback: () => void) => listen("open-settings", callback),
  onWindowFullscreen: (callback: (value: boolean) => void) => listen("window-fullscreen", (payload) => callback(Boolean(payload))),
  setTitleBarOverlayScheme: () => undefined,
  rendererReady: () => undefined,
};

function install() {
  if (!tauri()) return false;
  if (/Android/i.test(navigator.userAgent) || window.innerWidth < 700) {
    document.documentElement.dataset.tauriMobile = "1";
  }
  if ((window as unknown as { lakeNative?: unknown }).lakeNative) return true;
  const api = new Proxy(base, {
    get(target, property) {
      if (typeof property !== "string") return undefined;
      if (property in target) return target[property];
      if (property.startsWith("on")) return noopSubscription;
      console.warn("[tauri] 未实现的 native API:", property);
      return async () => null;
    },
  });
  (window as unknown as { lakeNative?: unknown }).lakeNative = api;
  // 独立移动端 UI 自带导航/返回栈；旧桌面壳的手机注入层只服务过渡壳层。
  if (document.documentElement.dataset.tauriMobileApp !== "1") {
    installMobileDrawer();
    installMobileSpaceBar();
    installMobileBackCloseGuard();
  }
  return true;
}

function installMobileBackCloseGuard() {
  if (document.documentElement.dataset.tauriMobile !== "1") return;
  const appWindow = (window as Window & { __TAURI__?: { window?: { getCurrentWindow?: () => { onCloseRequested?: (handler: (event: { preventDefault: () => void }) => void) => Promise<unknown>; close?: () => Promise<unknown> } } } }).__TAURI__?.window?.getCurrentWindow?.();
  const closeTop = (): boolean => {
    const viewport = window.visualViewport;
    if (viewport && viewport.height < window.innerHeight - 120) {
      (document.activeElement as HTMLElement | null)?.blur?.();
      return true;
    }
    const settings = document.querySelector<HTMLElement>(".settings-panel");
    if (settings) { settings.querySelector<HTMLElement>(".ln-close")?.click(); return true; }
    if (document.documentElement.classList.contains("tauri-mobile-sidebar-open")) {
      document.getElementById("tauri-mobile-sidebar-toggle")?.click();
      return true;
    }
    if (document.querySelector(".ln-scrim")) { document.querySelector<HTMLElement>(".ln-scrim")?.click(); return true; }
    if (document.querySelector(".top-menu, .ln-popover, .context-menu, .ln-dialog")) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return true;
    }
    return false;
  };
  const appApi = (window as Window & { __TAURI__?: { app?: { onBackButtonPress?: (handler: () => void) => Promise<unknown>; exit?: (code?: number) => Promise<unknown> } } }).__TAURI__?.app;
  void appApi?.onBackButtonPress?.(() => { if (!closeTop()) void appApi.exit?.(0); });
  void appWindow?.onCloseRequested?.((event) => { if (closeTop()) event.preventDefault(); });
}

function installMobileSpaceBar() {
  if (document.documentElement.dataset.tauriMobile !== "1" || document.getElementById("tauri-mobile-spacebar")) return;
  const bar = document.createElement("nav");
  bar.id = "tauri-mobile-spacebar";
  bar.className = "tauri-mobile-spacebar";
  const items: Array<[string, string, string]> = [
    ["知识库", "知识库", "知识"],
    ["小记", "小记", "小记"],
    ["标签", "标签", "标签"],
    ["AI 写作", "AI 写作", "AI"],
    ["日记", "日记", "日记"],
    ["偏好设置", "偏好设置", "设置"],
  ];
  for (const [label, target, short] of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = short;
    button.title = label;
    button.dataset.space = short;
    button.addEventListener("click", () => {
      const workspace = document.querySelector<HTMLButtonElement>(".toolbar__workspace");
      if (!workspace) return;
      workspace.click();
      setTimeout(() => {
        const item = [...document.querySelectorAll<HTMLElement>(".ln-menu__item")].find((node) => (node.textContent || "").startsWith(target));
        item?.click();
      }, 250);
    });
    bar.append(button);
  }
  document.body.append(bar);
}

function installMobileDrawer() {
  if (document.documentElement.dataset.tauriMobile !== "1" || document.getElementById("tauri-mobile-sidebar-toggle")) return;
  const backdrop = document.createElement("div");
  backdrop.className = "tauri-mobile-backdrop";
  backdrop.addEventListener("click", () => setOpen(false));
  const button = document.createElement("button");
  button.id = "tauri-mobile-sidebar-toggle";
  button.className = "tauri-mobile-sidebar-toggle";
  button.type = "button";
  button.textContent = "目录";
  const setOpen = (open: boolean) => {
    document.documentElement.classList.toggle("tauri-mobile-sidebar-open", open);
    button.textContent = open ? "关闭" : "目录";
    const panel = document.querySelector<HTMLElement>(".sidebar");
    if (panel) {
      panel.classList.toggle("tauri-mobile-sidebar-forced", open);
      for (const [name, value] of [["opacity", "1"], ["visibility", "visible"], ["transform", "none"]] as const) {
        if (open) panel.style.setProperty(name, value, "important");
        else panel.style.removeProperty(name);
      }
    }
  };
  button.addEventListener("click", () => setOpen(!document.documentElement.classList.contains("tauri-mobile-sidebar-open")));
  document.body.append(backdrop, button);
  const sidebar = document.querySelector(".sidebar");
  sidebar?.addEventListener("click", (event) => {
    if ((event.target as Element | null)?.closest?.(".tree-row")) window.setTimeout(() => setOpen(false), 120);
  });
  const settings = document.createElement("button");
  settings.className = "tauri-mobile-settings-toggle";
  settings.type = "button";
  settings.textContent = "设置";
  settings.addEventListener("click", () => {
    void (window as unknown as { __TAURI__?: { event?: { emit?: (name: string, payload?: unknown) => Promise<void> } } }).__TAURI__?.event?.emit?.("open-settings", {});
  });
  document.body.append(settings);
}

export function isTauriAndroid(): boolean {
  return /Android/i.test(navigator.userAgent) && Boolean(tauri());
}

/** Register the standalone mobile back stack handler; no-op outside the independent mobile shell. */
export function installTauriMobileBack(handler: () => void): () => void {
  if (document.documentElement.dataset.tauriMobileApp !== "1") return () => {};
  let cancelled = false;
  let unlisten: (() => void) | undefined;
  void tauri()?.app?.onBackButtonPress?.(handler).then((listener) => {
    const dispose = () => { void listener.unregister?.(); };
    if (cancelled) dispose();
    else unlisten = dispose;
  });
  return () => { cancelled = true; unlisten?.(); };
}

export async function exitTauriMobileApp(): Promise<void> {
  await tauri()?.app?.exit?.(0);
}

export const installTauriNative = install;
