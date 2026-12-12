/**
 * 桌面渲染层唯一原生能力入口（IPC 类型 + 封装）：共享组件一律 `native.X()` 调用——桌面走
 * window.lakeNative（preload.cjs）、移动走 src/mobile/bridge 的同一方法面（跨端契约面）。
 *
 * 边界（不做什么）：不写业务逻辑（主进程 Store/协作类）；不新增第二套调用通道；**不拆**（IPC 单一入口
 * 就是契约本体）；渲染层不接触明文密钥（AGENTS §5）。
 *
 * 单一来源指针：方法面 = electron/preload.cjs（IPC 四面 parity 测试对拍）；共享类型已下沉 core/、
 * lib/types 只留渲染层专属。红线/坑：**IPC 三处同步改** = main.ts(handle) + preload.cjs(invoke) +
 * 本文件(类型+封装)（AGENTS §7#6）；出网判据只走 core/cloudState.canTouchNetwork（AGENTS §3#20）；
 * AI 默认关 fail-closed、关闭任何路径不出网（AGENTS §4）。
 */

import type { CleanOrphanResult, DataHealthReport, DeepCleanupResult, DocumentTagLinks, DraftJournalEntry, LastHistoryCleanup, NoteDigest, NoteDocument, NoteInfo, OrphanAsset, QuickNoteDocument, QuickNoteImage, QuickNoteListSummary, QuickNoteTag, QuickNoteTrashItem, ResourceUploadInput, ResourceUploadOutput, S3GcLogItem, S3GcSettings, S3Settings, RestoreSyncConflictResult, SaveNoteResult, SaveQuickNoteInput, SyncConflictsSnapshot, SyncProgress, SyncResult, SyncSettings, SyncStatusInfo, TreeNode, WorkspaceSnapshot } from "./types";
import type { TrashItem } from "../core/trashPolicy";
import type { NoteKind } from "../core/noteKind";
import type { NoteInsertPosition } from "../core/treeRules";
import type { MissingBodyDoc, MissingQuickNoteDoc } from "../core/missingBody";
import type { AiChatMessage, AiChatRequestOptions, AiChatResult, AiListModelsResult, AiLocalFileRef, AiProviderPatch, AiSettingsPatch, AiSettingsView, AiStreamEvent, AiTestResult } from "../core/aiProviders";
import type {
  AiWritingComposerPatch,
  AiWritingConversation,
  AiWritingConversationCreateInput,
  AiWritingConversationDetail,
  AiWritingMessage,
  AiWritingMessageAppendInput,
  AiWritingMessagePatch,
} from "../core/aiWriting";
import type { S3TransferSummary } from "../core/s3ConfigTransfer";
import type { HostCapabilityFlags } from "./hostCapabilities";
import type { UpdateSettings, UpdateSettingsPatch, UpdateState } from "../core/update/updateTypes";
import type { PortableExportProgress, PortableExportResult, PortableExportStatus } from "../core/portable/portableFormat";

/** 全库搜索命中（IPC search_notes 返回项；DT-16：内联匿名类型改命名类型）。 */
export interface NoteSearchHit {
  id: string;
  kind?: "note" | "quick-note";
  title: string;
  snippet: string;
  matchType: "title" | "body";
  updatedAt?: string;
  parentTitle?: string | null;
}

/** 历史快照条目（IPC list_note_history 返回项）。 */
export interface NoteHistoryEntry {
  id: number;
  createdAt: string;
  size: number;
  contentHash: string;
  refCount: number;
  filePath: string;
  protectedUntil: string | null;
  /** 文档类型（同篇快照同类型）：渲染层据此预热预览分包。 */
  kind: NoteKind;
}

/** 安全模式状态快照（IPC get_safe_mode_state；主进程 electron/safeMode.ts 的同名快照）。 */
export interface SafeModeStateSnapshot {
  active: boolean;
  since?: string;
  reason?: string;
  crashTime?: string;
  occurrences?: number;
  logPath: string;
  dataDir: string;
}

/**
 * 退出安全模式：写 active:false + 清崩溃标记（下次启动正常）。
 * **ok:false = 未生效**（写盘/回读失败）：状态仍保留，UI 必须明说并建议重启再试。
 */
export type SafeModeExitResult =
  | { ok: true; state: { active: boolean; exitedAt?: string } }
  | { ok: false; reason: string; state?: { active: boolean; exitedAt?: string } };

/** 日记转为小记的结果（与主进程 electron/diaryQuickNoteConversion.ts 同形，跨片契约）。 */
export interface DiaryToQuickNoteResultShape {
  quickNoteId: string;
  /** 小记承载不了、被明确剥掉的卡片类型（去重；空 = 全部搬运）。 */
  droppedKinds: string[];
  /** 实际搬到小记资产作用域的媒体数（图片 + 附件）；0 = 本篇没有媒体（提示文案据此决定是否说「含图片/附件」）。 */
  carriedMediaCount: number;
}

/** 日记打开结果（与主进程 electron/diaryStore.ts 的 DiaryOpenResult 同形，跨片契约）。 */
export interface DiaryOpenResultShape {
  noteId: string;
  /** 本次是否真的新建了文档（false = 命中已有）。 */
  created: boolean;
  notebookId: string;
  /** 同名重复文档（历史脏数据）：只告警不删除。 */
  duplicates: string[];
}

/** 复制诊断：主进程直接把崩溃现场 + 环境写进剪贴板。 */
export interface SafeModeDiagnosticsResult { ok: boolean; text: string }

/** 缺正文文档从云端拉回的结果（失败以 reason 回报）。 */
export type RestoreMissingBodyResult =
  | { ok: true; title: string }
  | { ok: false; reason: "cloud-off" | "no-cloud-config" | "not-in-cloud" | "object-missing" | "hash-mismatch" };

/** 缺正文小记从云端拉回的结果（小记没有历史快照，这是唯一无损来源）。 */
export type RestoreMissingQuickNoteResult =
  | { ok: true }
  | { ok: false; reason: "cloud-off" | "no-cloud-config" | "not-in-cloud" | "object-missing" | "hash-mismatch" | "invalid-content" };

/** 小记 staging 入参：桌面传 `Uint8Array`（IPC 结构化克隆），移动端走 HTTP JSON 传 `number[]`。 */
export interface QuickNoteStageInput {
  bytes: Uint8Array | number[];
  filename: string;
}

/** 跨文档资产复制请求（IPC copy_note_assets）：源/目标文档都必须是安全路径段。 */
export interface CopyNoteAssetsRequest {
  sourceNoteId: string;
  targetNoteId: string;
  /** 源文档 note-assets 下的**磁盘名**（{13位时间戳}_{8位hex}.{ext}）。 */
  filenames: string[];
}

/** 复制成功的一条：filename/url 属于目标文档，sourceFilename 供调用方回填引用。 */
export interface CopiedNoteAssetRef {
  sourceFilename: string;
  filename: string;
  url: string;
  size: number;
  mime: string;
}

/** 单条复制失败（reason 已是可直接展示的中文）。 */
export interface CopyNoteAssetsFailure {
  filename: string;
  reason: string;
}

/** 一批复制的聚合结果（refs 与 failures 互斥完备；重复文件名只出现一次）。 */
export interface CopyNoteAssetsResult {
  refs: CopiedNoteAssetRef[];
  failures: CopyNoteAssetsFailure[];
}

export interface LakeNative {
  /** 本地资源服务器端口（可被 LAKE_ASSET_PORT 覆盖，多端同机双开用）。 */
  assetPort: number;
  /** 宿主能力：Web 客户端由 shim 下发；桌面/移动缺省按桌面处理。归一成显式字段见 lib/hostCapabilities.ts。 */
  capabilities?: HostCapabilityFlags;
  bootstrap(): Promise<WorkspaceSnapshot>;
  readNote(id: string): Promise<NoteDocument>;
  /** 正文文件是否缺失（只 stat；启动跳过缺正文文档用）。 */
  noteBodyMissing(id: string): Promise<boolean>;
  /** 资源页「缺正文」清单（只 stat；带历史快照数 / 同步基线 / 云可恢复判据）。 */
  listMissingBodies(): Promise<MissingBodyDoc[]>;
  /** 缺正文：从云端拉回该篇正文（显式动作；失败以 reason 回报）。 */
  restoreMissingBodyFromCloud(noteId: string): Promise<RestoreMissingBodyResult>;
  /** 缺正文：彻底删除该文档（移入回收站 → purge 写墓碑）。 */
  purgeMissingBody(noteId: string): Promise<void>;
  /** 缺正文小记清单（只 stat；带同步基线 / 搜索缓存 / 可恢复性）。 */
  listMissingQuickNotes(): Promise<MissingQuickNoteDoc[]>;
  /** 缺正文小记：从云端拉回（小记没有历史快照，这是唯一无损来源）。 */
  restoreMissingQuickNoteFromCloud(id: string): Promise<RestoreMissingQuickNoteResult>;
  /** 缺正文小记：用搜索索引缓存重建纯文本（图片/格式丢失）。 */
  restoreMissingQuickNoteFromText(id: string): Promise<QuickNoteDocument>;
  /** 缺正文小记：彻底删除（墓碑 + purge）。 */
  purgeMissingQuickNote(id: string): Promise<void>;
  getNoteDigest(id: string): Promise<NoteDigest | null>;
  /** 锁编辑（≠ 文档加密）。**桥接键冻结**：preload 仍导出 setNoteLocked / IPC 通道仍为 set_note_locked，
   * 本接口必须与 preload 的导出名逐字一致；应用层请用下面 `native.setNoteEditLocked` 封装。 */
  setNoteLocked(id: string, locked: boolean): Promise<NoteDocument>;
  /** AI（P0）：设置读写/连通性测试/流式对话/取消；Key 绝不出主进程（视图已脱敏）。 */
  aiGetSettings(): Promise<AiSettingsView>;
  aiSaveSettings(patch: AiSettingsPatch): Promise<AiSettingsView>;
  /** 可传未保存的草稿；省略则测已存配置。 */
  aiTestConnection(draft?: AiProviderPatch): Promise<AiTestResult>;
  /** 拉模型列表（草稿同上）；端点不实现时 ok:false，调用方回落手填。 */
  aiListModels(draft?: AiProviderPatch): Promise<AiListModelsResult>;
  /** options 缺省 = 用 provider 当前 thinking（与改动前一致）；见 core/aiProviders 的 AiChatRequestOptions。 */
  aiChat(requestId: string, messages: AiChatMessage[], options?: AiChatRequestOptions): Promise<AiChatResult>;
  aiCancel(requestId: string): Promise<void>;
  onAiStream(callback: (chunk: AiStreamEvent) => void): () => void;
  // ---- AI 写作空间（261109，桌面本地会话；不进 S3）----
  aiWritingList(): Promise<AiWritingConversation[]>;
  aiWritingGet(id: string): Promise<AiWritingConversationDetail | null>;
  aiWritingCreate(input: AiWritingConversationCreateInput): Promise<AiWritingConversation>;
  aiWritingRename(id: string, title: string): Promise<AiWritingConversation | null>;
  aiWritingComposer(id: string, patch: AiWritingComposerPatch): Promise<AiWritingConversation | null>;
  aiWritingDelete(id: string): Promise<{ ok: true }>;
  aiWritingAppendMessage(input: AiWritingMessageAppendInput): Promise<AiWritingMessage>;
  aiWritingUpdateMessage(id: string, patch: AiWritingMessagePatch): Promise<AiWritingMessage | null>;
  aiWritingDeleteLastAssistant(conversationId: string): Promise<{ ok: true }>;
  /** 主进程 dialog 选本机文件，只回引用/元数据（字节不进渲染层）。 */
  pickAiLocalFiles(): Promise<AiLocalFileRef[]>;
  /** 粘贴图片：字节仅此一次进主进程，落盘后只回 AiLocalFileRef（token 可跨重启预览/发送）。 */
  aiSavePastedImage(bytes: Uint8Array, mimeType: string, name?: string): Promise<AiLocalFileRef>;
  createNote(title: string, position?: NoteInsertPosition): Promise<NoteDocument>;
  /**
   * 保存正文。`baseHash`（可选，Batch4-D 保存版本守卫）= 打开/上次保存时的正文 sha256：
   * 磁盘已变 ⇒ 不写盘，返回 `SaveNoteConflict`（`ok:false` / `code:"external_changed"` / `diskHash`）。
   * 不传 = 旧行为（无条件写）。
   */
  saveNote(id: string, title: string, content: string, caches?: { markdown?: string | null; plain?: string | null }, baseHash?: string): Promise<SaveNoteResult>;
  updateNoteCaches(id: string, markdown: string | null, plain: string | null): Promise<void>;
  readNoteCaches(id: string): Promise<{ markdown: string | null; plain: string | null }>;
  listDraftJournals(): Promise<DraftJournalEntry[]>;
  saveDraftJournal(entry: DraftJournalEntry): Promise<void>;
  deleteDraftJournal(noteId: string): Promise<void>;
  ensureNoteCaches(id: string, lakeContent?: string): Promise<boolean>;
  getNotePaths(id: string): Promise<{ title: string; lakePath: string; assetsDir: string }>;
  /** 文档属性（元数据 + 字数 + 引用资产 + 历史快照） */
  getNoteInfo(id: string): Promise<NoteInfo>;
  /** 只改附件展示名（不动存储文件/路径） */
  renameAssetDisplay(noteId: string, filename: string, newName: string): Promise<{ ok: boolean; changed: number }>;
  pickExportDir(): Promise<string | null>;
  exportNote(id: string, format: "markdown" | "html" | "pdf" | "docx", baseDir?: string, options?: { pageIds?: string[] }): Promise<{ format: string; exportPath: string; imageCount: number; skipped: number; size: number }>;
  /** 手写板单页：自包含 SVG 文本（渲染层栅格化成 PNG；不落盘）。 */
  readInkPageSvg(id: string, pageIds: string[]): Promise<{ svg: string; width: number; height: number; title: string; imageCount: number; skipped: number }>;
  /** 手写板单页 → SVG 文件。 */
  exportInkPageSvg(id: string, pageIds: string[], baseDir?: string): Promise<{ exportPath: string; format: "svg" | "png"; size: number; imageCount: number; skipped: number }>;
  /** 手写板单页 → PNG 文件（字节由渲染层栅格化后回传）。 */
  saveInkPagePng(baseDir: string | undefined, title: string, bytes: Uint8Array): Promise<{ exportPath: string; format: "svg" | "png"; size: number; imageCount: number; skipped: number }>;
  /** 多维表：导出活动数据表为 CSV（UTF-8 BOM + CRLF，Excel 通用） */
  exportBitableCsv(id: string, baseDir?: string): Promise<{ exportPath: string; rowCount: number; size: number }>;
  /** 多维表：导出活动数据表为 ZIP（CSV + 附件/图片文件） */
  exportBitableZip(id: string, baseDir?: string): Promise<{ exportPath: string; rowCount: number; fileCount: number; skipped: number; size: number }>;
  /** 表格类：导出 CSV（多维表 = 活动数据表；表格 = 指定 / 第一张工作表） */
  exportTableCsv(id: string, baseDir?: string, sheetId?: string): Promise<{ exportPath: string; rowCount: number; size: number; sheetName?: string }>;
  /** 表格：导出全部工作表为 Excel（.xlsx，图片内嵌） */
  exportUsheetXlsx(id: string, baseDir?: string): Promise<{ exportPath: string; rowCount: number; sheetCount: number; imageCount: number; skipped: number; size: number }>;
  /** 多维表：系统选择框选一个 CSV 文件并读取文本（导入用；取消返回 null） */
  pickImportCsv(): Promise<{ name: string; content: string } | null>;
  pickBackupDir(): Promise<string | null>;
  runWorkspaceBackup(dir: string): Promise<{ backupPath: string; copiedDirs: string[] }>;
  prepareCloudRestore(): Promise<{ quarantinePath: string }>;
  confirmRelaunch(): Promise<boolean>;
  /** Batch4-A：系统选择框选一个整库备份（metadata*.sqlite3）；取消返回 null。 */
  pickBackupDatabase(): Promise<{ path: string; name: string } | null>;
  /** Batch4-A：从备份恢复主库（校验→隔离原库→替换）；成功后需重启应用。失败抛错（含回滚说明）。 */
  restoreWorkspaceFromBackup(filePath: string): Promise<{ ok: true; quarantinePath?: string; message?: string; requiresRestart: true }>;
  /** A3 整库导入：系统选择框选「整库备份」目录；取消返回 null。 */
  pickRestoreBackupDir(): Promise<string | null>;
  /** A3 整库导入：备份目录整目录恢复（校验→隔离当前工作区→全量拷回）；成功后需重启应用。失败抛错（含回滚说明）。 */
  restoreWorkspaceFromBackupDir(dir: string): Promise<{ ok: true; quarantinePath?: string; quickNotesRestored?: boolean; message?: string; requiresRestart: true }>;
  /** 便携包导入：系统文件选择框选 .zip.lln；取消返回 null。 */
  portableImportPickFile(): Promise<string | null>;
  /** 便携包导入（覆盖式）：校验→staging 换位（失败回滚）；成功后需重启应用。失败抛错（含回滚说明）。 */
  portableImportRun(): Promise<{ ok: boolean; quarantinePath?: string; quickNotesRestored?: boolean; requiresRestart?: boolean; message?: string }>;
  /** 261105：低频文件↔元数据扫描配置（小时，0 = 关闭后台扫描）。 */
  getFileScanSettings(): Promise<{ intervalHours: number }>;
  saveFileScanSettings(settings: { intervalHours: number }): Promise<{ intervalHours: number }>;
  /** 261105：手动扫描「文件在、行丢」候选（只读；结果 = 重建白名单）。 */
  scanRebuildCandidates(): Promise<import("./types").RebuildScanResultShape>;
  /** 261105：手动重建所选候选（只允许本次扫描 id；正文坏/非候选会被拒绝）。 */
  rebuildOrphanNotes(ids: string[]): Promise<import("./types").RebuildResultShape>;
  /** 261105：自动备份配置 + 上次备份状态（本机 settings）。 */
  getBackupSettings(): Promise<{ settings: import("./types").BackupSettingsShape; state: import("./types").BackupStateShape | null }>;
  saveBackupSettings(settings: import("./types").BackupSettingsShape): Promise<{ settings: import("./types").BackupSettingsShape }>;
  /** 261105：立即备份（main 单飞；失败返回可读 message，不抛）。 */
  runBackupNow(): Promise<{ state: import("./types").BackupStateShape | null; message: string }>;
  /** 261105 task-68：备份目录只读占用统计（份数/总字节/最新最旧；不读文件内容、不删文件）。 */
  getBackupUsage(): Promise<import("./types").BackupUsageShape>;
  /** 261106 批量操作（move / trash / tag-add / tag-remove）：先全部校验再单事务执行，逐条结果。 */
  batchNotes(payload: import("./types").BatchNotesRequestShape): Promise<import("./types").BatchNotesResultShape>;
  /** 261106 文档「创建副本」：新 id + 正文/资源全量复制（资源 URL 重写），逐条结果；两端契约同形。 */
  duplicateNotes(payload: import("./types").DuplicateNotesRequestShape): Promise<import("./types").DuplicateNotesResultShape>;
  /** 261108：取消批量创建副本（按请求 id；已提交的条目不会回滚）。 */
  cancelDuplicateNotes(requestId: string): Promise<boolean>;
  /** 261108：批量创建副本进度（返回取消订阅函数）。 */
  onDuplicateProgress(callback: (progress: import("./types").DuplicateNotesProgressShape) => void): () => void;
  /** 261106 Markdown 导入：多选 .md 文件（取消 → 空数组；正文由主进程读取，>20MB 标记 tooLarge）。 */
  pickMarkdownFiles(): Promise<import("./types").MarkdownPickedFileShape[]>;
  /** 261108 多选导入：按类型过滤（缺省 all）；返回 Markdown / Word(.docx) / Excel(.xlsx) / CSV。 */
  pickImportFiles(kind?: import("./types").ImportPickerKind): Promise<import("./types").ImportPickedFileShape[]>;
  /** 261106 Markdown 导入：选择文件夹递归扫描（保留 relativePath；上限 500 截断）。 */
  /** 261106 Markdown 导入：读一张本地图片字节（png/jpg/jpeg/gif/webp，≤20MB）。 */
  readImportImage(filePath: string): Promise<import("./types").ImportImageShape>;
  /** 261106 批量导出：按类型默认格式（doc→md 资料包 / usheet·bitable→csv / ink·board→pdf）导出到同一目录（dirPath 缺省弹选择框；取消 ⇒ cancelled）。 */
  exportNotesBatch(payload: import("./types").BatchExportRequestShape): Promise<import("./types").BatchExportResultShape>;
  /** 261106 task-95：受控写盘（画板 PNG/SVG 字节落到本次选择框选中的导出目录；只允许 png/svg、≤50MB）。 */
  writeBatchExportFile(payload: import("./types").WriteBatchExportFileShape): Promise<{ ok: boolean; path: string }>;
  /** 261106 task-88：批量导出后打开所在文件夹（主进程只允许最近一次选择框选中的目录）。 */
  openExportDir(dirPath: string): Promise<{ ok: boolean; error?: string; path: string }>;
  setNodeIcon(id: string, icon: string | null): Promise<TreeNode>;
  searchNotes(query: string, limit?: number): Promise<NoteSearchHit[]>;
  rebuildSearchIndex(): Promise<boolean>;
  deleteNote(id: string): Promise<void>;
  listTreeNodes(): Promise<TreeNode[]>;
  listNoteSummaries(): Promise<import("./types").NoteSummary[]>;
  /** 新建笔记本；`space`（261109）= 日记本标记（"diary" | null，其它值按非日记处理）。 */
  createNotebook(title: string, space?: "diary" | null, position?: NoteInsertPosition): Promise<TreeNode>;
  /**
   * 日记（261109，**桌面专有**；移动端有自己的日记页）：幂等打开某一天。
   * 只传 dateKey —— 主进程重新 plan，已存在直接返回（created=false），连点两次只产生一篇。
   */
  /** `mode`：省略 = 当天已有就开最新、没有就建；`"new"` = 永远新建一篇（一天多篇）。 */
  diaryOpenDate(dateKey: string, mode?: "open" | "new"): Promise<DiaryOpenResultShape>;
  /** 日记转为小记（261112 task-92）：正文/媒体原样搬运，成功后日记进回收站（可恢复）。 */
  diaryToQuickNote(noteId: string): Promise<DiaryToQuickNoteResultShape>;
  /** @param position 261117 新建位置（顶部新增/末尾追加；缺省末尾）。 */
  /** afterSortOrder（261120）= 同父级锚点（上下方新建）；非整数被主进程忽略。 */
  createGroup(parentId: string, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<TreeNode>;
  renameTreeNode(id: string, title: string): Promise<TreeNode>;
  /** afterSortOrder（261120）= 指定同父级锚点：新文档落在该 sort_order 之后（上方新建传锚点-1）。 */
  createNoteIn(parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<NoteDocument>;
  /** 新建表格文档（kind=sheet，v6）。 */
  createUsheetIn(parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<NoteDocument>;
  /** 新建多维表文档（kind=bitable，v6）。 */
  createBitableIn(parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<NoteDocument>;
  /** 新建画板文档（kind=board，v7）：正文是 Drawnix/Plait 场景 JSON。 */
  createBoardIn(parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<NoteDocument>;
  /** 新建手写板文档（kind=ink）：正文是矢量墨迹 JSON。 */
  createInkIn(parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number): Promise<NoteDocument>;
  moveTreeNode(id: string, parentId: string | null, sortOrder: number): Promise<TreeNode>;
  moveTreeNodeOrdered(id: string, parentId: string | null, orderedIds: string[]): Promise<TreeNode>;
  reorderTreeNodes(parentId: string | null, orderedIds: string[]): Promise<void>;
  deleteTreeNode(id: string): Promise<void>;
  listTrash(): Promise<TrashItem[]>;
  restoreTrash(id: string): Promise<{ parentId: string | null; parentTitle: string; fellBack: boolean }>;
  /** 回收站预览：按需补拉该笔记本地缺失的资源（不恢复）。返回 warnings（best-effort）。 */
  ensureTrashNoteAssets(id: string): Promise<{ warnings: string[]; skipped: "unconfigured" | "offline" | null }>;
  purgeTrash(id: string): Promise<void>;
  /** 清空回收站；返回值区分「实际删除 / 跳过」（日记本不可删除，跳过项不并入 purged）。 */
  emptyTrash(): Promise<{ purged: number; skipped: number }>;
  createHistorySnapshot(noteId: string, content?: string, force?: boolean): Promise<number | null>;
  listNoteHistory(noteId: string): Promise<NoteHistoryEntry[]>;
  restoreHistory(historyId: number): Promise<void>;
  deleteHistory(historyId: number): Promise<void>;
  cleanupHistory(): Promise<{ deletedSnapshots: number; freedBytes: number }>;
  getHistorySettings(): Promise<{ maxSnapshots: number; retentionDays: number; cleanupIntervalHours: number; snapshotIntervalMinutes: number }>;
  saveHistorySettings(settings: { maxSnapshots: number; retentionDays: number; cleanupIntervalHours: number; snapshotIntervalMinutes: number }): Promise<void>;
  getHistoryStats(): Promise<{ snapshotCount: number; totalBytes: number }>;
  getLastHistoryCleanup(): Promise<LastHistoryCleanup>;
  listNoteOrphans(noteId: string): Promise<Array<{ filename: string; size: number; mimeType: string; protectedByHistory: boolean }>>;
  previewHistorySnapshot(historyId: number): Promise<{
    /** 文档类型：doc 的 html 是 Lake 正文（viewer 渲染）；非 doc 是内部 JSON（结构化预览）。 */
    kind: NoteKind;
    plain: string;
    html: string;
    createdAt: string;
    contentHash: string;
  } | null>;
  previewNoteOrphan(noteId: string, filename: string): Promise<{ kind: "image" | "text"; data: string; size: number } | null>;
  cleanNoteOrphans(noteId: string, filenames?: string[]): Promise<{ count: number; freedBytes: number }>;
  uploadResource(input: ResourceUploadInput, noteId: string): Promise<ResourceUploadOutput>;
  /**
   * 跨文档复制资产（内联数据表卡粘贴，261209）：主进程把源文档 note-assets 里的文件复制进
   * 目标文档目录、换新磁盘名并登记孤儿，返回目标文档的新引用。桌面专属（移动端无此通道）。
   */
  copyNoteAssets(request: CopyNoteAssetsRequest): Promise<CopyNoteAssetsResult>;
  /**
   * 远程图片「原生长下载」（仅移动端，261114 三批）：原生把 URL 直接落盘成资产，字节不过桥。
   * 桌面没有该方法（桌面走 downloadRemoteResource 主进程下载）；旧 APK 也没有 ⇒ 调用方先判
   * nativeBridgeCanDownloadRemoteAsset() 再调，否则回退渲染层 fetch。
   */
  downloadRemoteAsset?(url: string, noteId: string, limits?: { timeoutMs?: number; maxAttempts?: number }): Promise<ResourceUploadOutput>;
  downloadRemoteResource(url: string, noteId: string, limits?: { timeoutMs?: number; maxAttempts?: number }): Promise<ResourceUploadOutput>;
  listOrphanAssets(): Promise<OrphanAsset[]>;
  cleanOrphanAssets(): Promise<CleanOrphanResult>;
  deleteOrphanAsset(id: number): Promise<{ deleted: boolean; freedBytes: number }>;
  readOrphanPreview(id: number): Promise<{ filename: string; mimeType: string; supported: boolean; dataUrl?: string }>;
  listRemovedAssets(): Promise<Array<{ noteId: string; filename: string; status: "orphan" | "history"; orphanId?: number; size: number; mimeType: string; noteTitle?: string; noteState?: "active" | "trash" | "missing"; detectedAt?: string; fileMissing?: boolean }>>;
  readAssetPreview(noteId: string, filename: string): Promise<{ filename: string; mimeType: string; supported: boolean; dataUrl?: string }>;
  /** 列出某篇文档 note-assets 里的图片（多文档推理的附件源；只回 filename/size/mimeType，不算 sha）。 */
  listNoteImageAssets(noteId: string): Promise<Array<{ filename: string; size: number; mimeType: string }>>;
  /** 附件操作（桌面本地优先）：系统默认应用打开。 */
  openAttachment(noteId: string, filename: string): Promise<{ ok: boolean; error?: string }>;
  /** 附件操作：在文件管理器中显示。 */
  showAttachmentInFolder(noteId: string, filename: string): Promise<{ ok: boolean }>;
  /** 在文件管理器中显示笔记 .lake 文件 */
  revealNoteFile(id: string): Promise<{ ok: boolean }>;
  /** 打开笔记的附件文件夹 */
  openNoteAssets(id: string): Promise<{ ok: boolean; error?: string }>;
  copyAssetPath(noteId: string, filename: string): Promise<string>;
  /** 复制图片到系统剪贴板 */
  copyAssetImage(noteId: string, filename: string): Promise<{ ok: boolean }>;
  /** 另存为：把单个附件复制到用户选择的位置（suggestedName 为卡片展示名） */
  saveAssetAs(noteId: string, filename: string, suggestedName?: string): Promise<{ ok: boolean; path?: string; canceled?: boolean }>;
  getS3Settings(): Promise<S3Settings | null>;
  saveS3Settings(settings: S3Settings): Promise<void>;
  /** 功能一（SYNC-PROTOCOL §21）：S3 配置探测三态（限前缀、只提示）。 */
  s3ProbeTarget(): Promise<{ kind: "empty" | "ours" | "foreign"; hint: { tone: string; text: string } | null; error?: string }>;
  /** 导出 S3 配置文件（主进程弹保存框 + 加密封装；渲染层不接触明文 Secret）。 */
  exportS3ConfigFile(): Promise<{ ok: boolean; canceled?: boolean; path?: string }>;
  /** 导入 S3 配置文件（主进程弹选择框 + 解码/校验/落库；返回脱敏摘要）。 */
  importS3ConfigFile(): Promise<{ ok: boolean; canceled?: boolean; summary?: S3TransferSummary }>;
  /** 备用：导入 S3 配置迁移码（手机端「导出迁移码」→ 桌面粘贴）。 */
  importS3Config(code: string): Promise<{ summary: S3TransferSummary }>;
  testS3Connection(): Promise<string>;
  getSyncSettings(): Promise<SyncSettings>;
  saveSyncSettings(settings: SyncSettings): Promise<SyncSettings & { alignWarning?: string }>;
  syncNow(): Promise<SyncResult>;
  getSyncStatus(): Promise<SyncStatusInfo>;
  getSyncPendingSummary(): Promise<import("./types").SyncPendingSummary>;
  /** 列表只回投影（DT-05：不读正文）；单条完整文档用 readQuickNote。 */
  listQuickNotes(): Promise<QuickNoteListSummary[]>;
  readQuickNote(id: string): Promise<QuickNoteDocument>;
  createQuickNote(input: SaveQuickNoteInput): Promise<QuickNoteDocument>;
  updateQuickNote(id: string, input: SaveQuickNoteInput): Promise<QuickNoteDocument>;
  /** 标签关系（独立 API）：整组替换，返回更新后的小记。 */
  setQuickNoteTags(id: string, tagIds: string[]): Promise<QuickNoteDocument>;
  deleteQuickNote(id: string): Promise<void>;
  /** 标签目录（唯一来源；随 quick-notes 索引发同步；顺序/置顶是设备本地视图）。 */
  listQuickNoteTags(): Promise<QuickNoteTag[]>;
  createQuickNoteTag(name: string): Promise<QuickNoteTag>;
  updateQuickNoteTag(id: string, patch: { name?: string }): Promise<QuickNoteTag>;
  reorderQuickNoteTags(ids: string[]): Promise<QuickNoteTag[]>;
  mergeQuickNoteTags(sourceId: string, targetId: string): Promise<{ updated: number; failed: number }>;
  deleteQuickNoteTag(id: string): Promise<{ updated: number; failed: number }>;
  /** 字节走 Electron 结构化克隆：传 Uint8Array（大附件时 number[] 会凭空多出几百 MB 的数组）。 */
  stageQuickNoteImage(draftId: string, input: QuickNoteStageInput): Promise<QuickNoteImage>;
  /** 小记附件（内核 file 卡）暂存：与图片同一 staging 空间，宽高为 null。 */
  stageQuickNoteFile(draftId: string, input: QuickNoteStageInput): Promise<QuickNoteImage>;
  discardQuickNoteDraft(draftId: string): Promise<void>;
  discardStagedQuickNoteImage(draftId: string, imageId: string): Promise<void>;
  convertQuickNote(quickNoteId: string, notebookId: string): Promise<NoteDocument>;
  /** 「保存并同步」：只推这一条小记（其余小记在云端原样保留）。 */
  syncQuickNote(id: string): Promise<import("../core/quickNoteSyncTypes").QuickNotePushOutcome>;
  listQuickNoteTrash(): Promise<QuickNoteTrashItem[]>;
  /** 回收站小记只读预览（261124）：行已离开 quick_notes，走墓碑 + 保留正文文件的专用读口。 */
  readTrashQuickNote(id: string): Promise<QuickNoteDocument>;
  restoreQuickNote(id: string): Promise<QuickNoteDocument>;
  purgeQuickNote(id: string): Promise<void>;
  getS3GcSettings(): Promise<S3GcSettings>;
  saveS3GcSettings(settings: S3GcSettings): Promise<void>;
  listS3GcLog(): Promise<S3GcLogItem[]>;
  runDataHealthCheck(): Promise<DataHealthReport>;
  readAppLog(opts: { keyword?: string; maxLines?: number; context?: number }): Promise<{ matches: Array<{ line: string; hit: boolean }>; file: string; truncated: boolean; generatedAt: string }>;
  /** 关于页：版本与运行环境 + 数据与存储概览（只读）。 */
  getSystemInfo(): Promise<import("./types").SystemInfo>;
  /** 更新中心（桌面）：状态快照（IPC 与 update-state 事件同形）。 */
  updateGetState(): Promise<UpdateState>;
  /** 立即检查更新（manual：不算「自动检查」，不触发每版本自动弹窗）。 */
  updateCheck(): Promise<UpdateState>;
  /** 下载当前检测到的安装包（单飞；进度走 update-state 事件）。 */
  updateDownload(): Promise<UpdateState>;
  /** 打开已下载的安装包（路径由主进程记录，渲染层不能传路径）。 */
  updateOpenFile(): Promise<{ ok: boolean; path: string }>;
  updateOpenReleasePage(): Promise<{ ok: boolean; url: string }>;
  updateGetSettings(): Promise<UpdateSettings>;
  updateSetSettings(patch: UpdateSettingsPatch): Promise<UpdateSettings>;
  /** 忽略当前检测到的版本（下个版本恢复提示）。 */
  updateIgnoreVersion(version: string): Promise<UpdateState>;
  onUpdateState(callback: (state: UpdateState) => void): () => void;
  /** 便携包导出（桌面）：入口可用性 + 本进程上次导出结果。 */
  portableExportStatus(): Promise<PortableExportStatus>;
  /** 选择导出目录（返回路径不能由渲染层伪造；导出只认最近一次选择）。取消 = null。 */
  portableExportPickDir(): Promise<string | null>;
  /** 执行导出（进度走 onPortableExportProgress 事件）。 */
  portableExportRun(): Promise<PortableExportResult>;
  onPortableExportProgress(callback: (progress: PortableExportProgress) => void): () => void;
  /** 关于页：在文件管理器中显示白名单目录（kind 由主进程解析，绝不传路径）。 */
  revealDataFolder(kind: import("./types").DataFolderKind): Promise<{ ok: boolean; path: string }>;
  /** 画板自定义素材文件夹（设备本地；list/save/delete/open 单入口）。 */
  boardMaterials(request: import("../core/boardMaterialFile").BoardMaterialsRequest): Promise<unknown>;
  runS3DeepCleanup(dryRun: boolean, ignoreRetention?: boolean): Promise<DeepCleanupResult>;
  getTrashReminder(): Promise<Array<{ id: string; title: string; deletedAt: string }>>;
  /** 安全模式（Batch3-B）：本次启动是否处于安全模式 + 崩溃摘要。 */
  /** 同步记录（P1）：本机账本（按时间倒序 + 未读数）。 */
  listSyncConflicts(): Promise<SyncConflictsSnapshot>;
  /** 标记已读（可指定 ids；不传 = 全部）→ 返回最新未读数。 */
  ackSyncConflicts(ids?: string[]): Promise<{ acked: number; unacked: number }>;
  /** 恢复「本地被覆盖版」：用历史快照恢复并按 local-wins 重传（失败给可读原因）。 */
  restoreSyncConflict(id: string): Promise<RestoreSyncConflictResult>;
  /** 文档标签（P1）：整表关系（noteId → tagIds，本机 position 顺序）；主库 tag_links(kind='note')。 */
  listNoteTagLinks(): Promise<DocumentTagLinks>;
  /** 文档标签（P1）：整组替换某文档的标签关系（不创建标签；返回落库顺序）。 */
  setNoteTags(noteId: string, tagIds: string[]): Promise<string[]>;
  getSafeModeState(): Promise<SafeModeStateSnapshot>;
  /** 退出安全模式（下次启动正常）：写 active:false 并清崩溃标记。 */
  exitSafeMode(): Promise<SafeModeExitResult>;
  /** 复制诊断（崩溃现场/环境/日志路径）到系统剪贴板。 */
  copySafeModeDiagnostics(): Promise<SafeModeDiagnosticsResult>;
  /** 浏览器端服务（桌面附属窗口；仅本机、不落盘、每次启动默认关闭）。 */
  getWebStatus(): Promise<{ enabled: boolean; port: number; url: string }>;
  setWebEnabled(enabled: boolean): Promise<{ enabled: boolean; port: number; url: string }>;
  /** 用系统默认浏览器打开浏览器端地址（由主进程构造，失败返回 reason）。 */
  openWebClient(): Promise<{ ok: boolean; reason?: string }>;
  onSyncProgress(callback: (progress: SyncProgress) => void): () => void;
  onPendingSummaryChanged(callback: (summary: import("./types").SyncPendingSummary) => void): () => void;
  /** 目录树结构变更（其它窗口/浏览器端写入后广播）→ 调用方重读目录树。 */
  onLibraryChanged(callback: (detail: { channel?: string }) => void): () => void;
  /** 正文变更（其它窗口/浏览器端保存后广播；只带 id/hash）→ 调用方按"是否打开"决定是否重读。 */
  onNoteBodyChanged(callback: (detail: import("./types").NoteBodyChangedDetail) => void): () => void;
  /** 窗口全屏（macOS 独立 Space）状态变化 → 顶栏据此去掉红绿灯让位（返回取消订阅）。 */
  onWindowFullscreen(callback: (fullscreen: boolean) => void): () => void;
  /** win32 融合标题栏：把主题色阶（light/dark 档）上报给原生窗口控制按钮配色；非 win32 主进程忽略。 */
  setTitleBarOverlayScheme?(scheme: "light" | "dark"): void;
  /** macOS 菜单「设置…（⌘,）」→ 打开设置面板（返回取消订阅）。 */
  onOpenSettings(callback: () => void): () => void;
}

declare global {
  interface Window { lakeNative?: LakeNative; }
}

/** 是否存在原生桥：桌面 Electron 与移动 Capacitor **都**注入 window.lakeNative。 */
export const hasNativeBridge = () => typeof window.lakeNative !== "undefined";

/** 移动端原生「远程图片直接落盘」是否可用（261114 三批；旧 APK 没有该方法）。 */
export const canDownloadRemoteAsset = (): boolean =>
  typeof window.lakeNative?.downloadRemoteAsset === "function";

/** Capacitor 原生平台（Android/iOS）判定；桌面 Electron 的 Capacitor.isNativePlatform() 实测为 false，web 为 "web"。 */
export const isCapacitorNativePlatform = () =>
  (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() === true;
const isCapacitorNative = isCapacitorNativePlatform;

/**
 * 是否桌面（Electron）壳。
 * 注意：移动端（Capacitor）**也**注入 window.lakeNative，所以不能只凭它判断；
 * 旧实现 `typeof lakeNative !== "undefined"` 在安卓同样返回 true，导致移动端误走桌面路径
 * （如 native.downloadRemoteResource / native.onSyncProgress 在移动端并不存在 → 抛错）。
 * 判据：有原生桥 且 不是 Capacitor 原生平台。
 */
export const isDesktop = () => hasNativeBridge() && !isCapacitorNative();

function api(): LakeNative {
  if (!window.lakeNative) throw new Error("原生桥接未就绪，请在 Electron 环境中运行");
  return window.lakeNative;
}

export const native = {
  /** 宿主能力（Web shim 下发；桌面/移动缺省 = 桌面）。 */
  get capabilities(): HostCapabilityFlags {
    return api().capabilities ?? { browserClient: false, nativeDialog: true };
  },
  bootstrap: () => api().bootstrap(),
  readNote: (id: string) => api().readNote(id),
  noteBodyMissing: (id: string) => api().noteBodyMissing(id),
  listMissingBodies: () => api().listMissingBodies(),
  restoreMissingBodyFromCloud: (id: string) => api().restoreMissingBodyFromCloud(id),
  purgeMissingBody: (id: string) => api().purgeMissingBody(id),
  getNoteDigest: (id: string) => api().getNoteDigest(id),
  /** 锁编辑（应用侧名字）；底层桥接键仍是冻结的 setNoteLocked（见 LakeNative 注释）。 */
  setNoteEditLocked: (id: string, locked: boolean) => api().setNoteLocked(id, locked),
  aiGetSettings: () => api().aiGetSettings(),
  aiSaveSettings: (patch: AiSettingsPatch) => api().aiSaveSettings(patch),
  aiTestConnection: (draft?: AiProviderPatch) => api().aiTestConnection(draft),
  aiListModels: (draft?: AiProviderPatch) => api().aiListModels(draft),
  aiChat: (requestId: string, messages: AiChatMessage[], options?: AiChatRequestOptions) => api().aiChat(requestId, messages, options),
  aiCancel: (requestId: string) => api().aiCancel(requestId),
  onAiStream: (callback: (chunk: AiStreamEvent) => void) => api().onAiStream(callback),
  aiWritingList: () => api().aiWritingList(),
  aiWritingGet: (id: string) => api().aiWritingGet(id),
  aiWritingCreate: (input: AiWritingConversationCreateInput) => api().aiWritingCreate(input),
  aiWritingRename: (id: string, title: string) => api().aiWritingRename(id, title),
  aiWritingComposer: (id: string, patch: AiWritingComposerPatch) => api().aiWritingComposer(id, patch),
  aiWritingDelete: (id: string) => api().aiWritingDelete(id),
  aiWritingAppendMessage: (input: AiWritingMessageAppendInput) => api().aiWritingAppendMessage(input),
  aiWritingUpdateMessage: (id: string, patch: AiWritingMessagePatch) => api().aiWritingUpdateMessage(id, patch),
  aiWritingDeleteLastAssistant: (conversationId: string) => api().aiWritingDeleteLastAssistant(conversationId),
  pickAiLocalFiles: () => api().pickAiLocalFiles(),
  aiSavePastedImage: (bytes: Uint8Array, mimeType: string, name?: string) => api().aiSavePastedImage(bytes, mimeType, name),
  createNote: (title: string, position?: NoteInsertPosition) => api().createNote(title, position),
  saveNote: (id: string, title: string, content: string, caches?: { markdown?: string | null; plain?: string | null }, baseHash?: string) => api().saveNote(id, title, content, caches, baseHash),
  updateNoteCaches: (id: string, markdown: string | null, plain: string | null) => api().updateNoteCaches(id, markdown, plain),
  readNoteCaches: (id: string) => api().readNoteCaches(id),
  listDraftJournals: () => api().listDraftJournals(),
  saveDraftJournal: (entry: DraftJournalEntry) => api().saveDraftJournal(entry),
  deleteDraftJournal: (noteId: string) => api().deleteDraftJournal(noteId),
  ensureNoteCaches: (id: string, lakeContent?: string) => api().ensureNoteCaches(id, lakeContent),
  getNotePaths: (id: string) => api().getNotePaths(id),
  getNoteInfo: (id: string) => api().getNoteInfo(id),
  renameAssetDisplay: (noteId: string, filename: string, newName: string) => api().renameAssetDisplay(noteId, filename, newName),
  pickExportDir: () => api().pickExportDir(),
  exportNote: (id: string, format: "markdown" | "html" | "pdf" | "docx", baseDir?: string, options?: { pageIds?: string[] }) => api().exportNote(id, format, baseDir, options),
  readInkPageSvg: (id: string, pageIds: string[]) => api().readInkPageSvg(id, pageIds),
  exportInkPageSvg: (id: string, pageIds: string[], baseDir?: string) => api().exportInkPageSvg(id, pageIds, baseDir),
  saveInkPagePng: (baseDir: string | undefined, title: string, bytes: Uint8Array) => api().saveInkPagePng(baseDir, title, bytes),
  exportBitableCsv: (id: string, baseDir?: string) => api().exportBitableCsv(id, baseDir),
  exportBitableZip: (id: string, baseDir?: string) => api().exportBitableZip(id, baseDir),
  exportTableCsv: (id: string, baseDir?: string, sheetId?: string) => api().exportTableCsv(id, baseDir, sheetId),
  exportUsheetXlsx: (id: string, baseDir?: string) => api().exportUsheetXlsx(id, baseDir),
  pickImportCsv: () => api().pickImportCsv(),
  pickBackupDir: () => api().pickBackupDir(),
  runWorkspaceBackup: (dir: string) => api().runWorkspaceBackup(dir),
  prepareCloudRestore: () => api().prepareCloudRestore(),
  confirmRelaunch: () => api().confirmRelaunch(),
  pickBackupDatabase: () => api().pickBackupDatabase(),
  restoreWorkspaceFromBackup: (filePath: string) => api().restoreWorkspaceFromBackup(filePath),
  pickRestoreBackupDir: () => api().pickRestoreBackupDir(),
  restoreWorkspaceFromBackupDir: (dir: string) => api().restoreWorkspaceFromBackupDir(dir),
  portableImportPickFile: () => api().portableImportPickFile(),
  portableImportRun: () => api().portableImportRun(),
  getFileScanSettings: () => api().getFileScanSettings(),
  saveFileScanSettings: (settings: { intervalHours: number }) => api().saveFileScanSettings(settings),
  getBackupSettings: () => api().getBackupSettings(),
  saveBackupSettings: (settings: import("./types").BackupSettingsShape) => api().saveBackupSettings(settings),
  runBackupNow: () => api().runBackupNow(),
  getBackupUsage: () => api().getBackupUsage(),
  batchNotes: (payload: import("./types").BatchNotesRequestShape) => api().batchNotes(payload),
  duplicateNotes: (payload: import("./types").DuplicateNotesRequestShape) => api().duplicateNotes(payload),
  cancelDuplicateNotes: (requestId: string) => api().cancelDuplicateNotes(requestId),
  onDuplicateProgress: (callback: (progress: import("./types").DuplicateNotesProgressShape) => void) => api().onDuplicateProgress(callback),
  pickMarkdownFiles: () => api().pickMarkdownFiles(),
  pickImportFiles: (kind?: import("./types").ImportPickerKind) => api().pickImportFiles(kind),
  readImportImage: (filePath: string) => api().readImportImage(filePath),
  exportNotesBatch: (payload: import("./types").BatchExportRequestShape) => api().exportNotesBatch(payload),
  writeBatchExportFile: (payload: import("./types").WriteBatchExportFileShape) => api().writeBatchExportFile(payload),
  openExportDir: (dirPath: string) => api().openExportDir(dirPath),
  scanRebuildCandidates: () => api().scanRebuildCandidates(),
  rebuildOrphanNotes: (ids: string[]) => api().rebuildOrphanNotes(ids),
  setNodeIcon: (id: string, icon: string | null) => api().setNodeIcon(id, icon),
  searchNotes: (query: string, limit?: number) => api().searchNotes(query, limit),
  rebuildSearchIndex: () => api().rebuildSearchIndex(),
  deleteNote: (id: string) => api().deleteNote(id),
  listTreeNodes: () => api().listTreeNodes(),
  listNoteSummaries: () => api().listNoteSummaries(),
  createNotebook: (title: string, space?: "diary" | null, position?: NoteInsertPosition) => api().createNotebook(title, space, position),
  diaryOpenDate: (dateKey: string, mode?: "open" | "new") => api().diaryOpenDate(dateKey, mode),
  diaryToQuickNote: (noteId: string) => api().diaryToQuickNote(noteId),
  createGroup: (parentId: string, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createGroup(parentId, title, position, afterSortOrder),
  renameTreeNode: (id: string, title: string) => api().renameTreeNode(id, title),
  createNoteIn: (parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createNoteIn(parentId, title, position, afterSortOrder),
  createUsheetIn: (parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createUsheetIn(parentId, title, position, afterSortOrder),
  createBitableIn: (parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createBitableIn(parentId, title, position, afterSortOrder),
  createBoardIn: (parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createBoardIn(parentId, title, position, afterSortOrder),
  createInkIn: (parentId: string | null, title: string, position?: NoteInsertPosition, afterSortOrder?: number) => api().createInkIn(parentId, title, position, afterSortOrder),
  moveTreeNode: (id: string, parentId: string | null, sortOrder: number) => api().moveTreeNode(id, parentId, sortOrder),
  moveTreeNodeOrdered: (id: string, parentId: string | null, orderedIds: string[]) => api().moveTreeNodeOrdered(id, parentId, orderedIds),
  reorderTreeNodes: (parentId: string | null, orderedIds: string[]) => api().reorderTreeNodes(parentId, orderedIds),
  deleteTreeNode: (id: string) => api().deleteTreeNode(id),
  listTrash: () => api().listTrash(),
  restoreTrash: (id: string) => api().restoreTrash(id),
  ensureTrashNoteAssets: (id: string) => api().ensureTrashNoteAssets(id),
  purgeTrash: (id: string) => api().purgeTrash(id),
  emptyTrash: () => api().emptyTrash(),
  createHistorySnapshot: (noteId: string, content?: string, force?: boolean) => api().createHistorySnapshot(noteId, content, force),
  listNoteHistory: (noteId: string) => api().listNoteHistory(noteId),
  restoreHistory: (historyId: number) => api().restoreHistory(historyId),
  deleteHistory: (historyId: number) => api().deleteHistory(historyId),
  cleanupHistory: () => api().cleanupHistory(),
  getHistorySettings: () => api().getHistorySettings(),
  saveHistorySettings: (settings: { maxSnapshots: number; retentionDays: number; cleanupIntervalHours: number; snapshotIntervalMinutes: number }) => api().saveHistorySettings(settings),
  getHistoryStats: () => api().getHistoryStats(),
  getLastHistoryCleanup: () => api().getLastHistoryCleanup(),
  listNoteOrphans: (noteId: string) => api().listNoteOrphans(noteId),
  previewHistorySnapshot: (historyId: number) => api().previewHistorySnapshot(historyId),
  previewNoteOrphan: (noteId: string, filename: string) => api().previewNoteOrphan(noteId, filename),
  cleanNoteOrphans: (noteId: string, filenames?: string[]) => api().cleanNoteOrphans(noteId, filenames),
  uploadResource: (input: ResourceUploadInput, noteId: string) => api().uploadResource(input, noteId),
  copyNoteAssets: (request: CopyNoteAssetsRequest) => api().copyNoteAssets(request),
  downloadRemoteResource: (url: string, noteId: string, limits?: { timeoutMs?: number; maxAttempts?: number }) => api().downloadRemoteResource(url, noteId, limits),
  /** 移动端原生远程下载（旧 APK 没有 → 调用前先 canDownloadRemoteAsset）。 */
  downloadRemoteAsset: (url: string, noteId: string, limits?: { timeoutMs?: number; maxAttempts?: number }) => api().downloadRemoteAsset!(url, noteId, limits),
  listOrphanAssets: () => api().listOrphanAssets(),
  cleanOrphanAssets: () => api().cleanOrphanAssets(),
  deleteOrphanAsset: (id: number) => api().deleteOrphanAsset(id),
  readOrphanPreview: (id: number) => api().readOrphanPreview(id),
  listRemovedAssets: () => api().listRemovedAssets(),
  readAssetPreview: (noteId: string, filename: string) => api().readAssetPreview(noteId, filename),
  listNoteImageAssets: (noteId: string) => api().listNoteImageAssets(noteId),
  openAttachment: (noteId: string, filename: string) => api().openAttachment(noteId, filename),
  showAttachmentInFolder: (noteId: string, filename: string) => api().showAttachmentInFolder(noteId, filename),
  revealNoteFile: (id: string) => api().revealNoteFile(id),
  openNoteAssets: (id: string) => api().openNoteAssets(id),
  copyAssetPath: (noteId: string, filename: string) => api().copyAssetPath(noteId, filename),
  copyAssetImage: (noteId: string, filename: string) => api().copyAssetImage(noteId, filename),
  saveAssetAs: (noteId: string, filename: string, suggestedName?: string) => api().saveAssetAs(noteId, filename, suggestedName),
  getS3Settings: () => api().getS3Settings(),
  saveS3Settings: (settings: S3Settings) => api().saveS3Settings(settings),
  s3ProbeTarget: () => api().s3ProbeTarget(),
  exportS3ConfigFile: () => api().exportS3ConfigFile(),
  importS3ConfigFile: () => api().importS3ConfigFile(),
  importS3Config: (code: string) => api().importS3Config(code),
  testS3Connection: () => api().testS3Connection(),
  getSyncSettings: () => api().getSyncSettings(),
  saveSyncSettings: (settings: SyncSettings) => api().saveSyncSettings(settings),
  syncNow: () => api().syncNow(),
  getSyncStatus: () => api().getSyncStatus(),
  getSyncPendingSummary: () => api().getSyncPendingSummary(),
  listQuickNotes: () => api().listQuickNotes(),
  readQuickNote: (id: string) => api().readQuickNote(id),
  createQuickNote: (input: SaveQuickNoteInput) => api().createQuickNote(input),
  updateQuickNote: (id: string, input: SaveQuickNoteInput) => api().updateQuickNote(id, input),
  setQuickNoteTags: (id: string, tagIds: string[]) => api().setQuickNoteTags(id, tagIds),
  deleteQuickNote: (id: string) => api().deleteQuickNote(id),
  listQuickNoteTags: () => api().listQuickNoteTags(),
  createQuickNoteTag: (name: string) => api().createQuickNoteTag(name),
  updateQuickNoteTag: (id: string, patch: { name?: string }) => api().updateQuickNoteTag(id, patch),
  reorderQuickNoteTags: (ids: string[]) => api().reorderQuickNoteTags(ids),
  mergeQuickNoteTags: (sourceId: string, targetId: string) => api().mergeQuickNoteTags(sourceId, targetId),
  deleteQuickNoteTag: (id: string) => api().deleteQuickNoteTag(id),
  stageQuickNoteImage: (draftId: string, input: QuickNoteStageInput) => api().stageQuickNoteImage(draftId, input),
  stageQuickNoteFile: (draftId: string, input: QuickNoteStageInput) => api().stageQuickNoteFile(draftId, input),
  discardQuickNoteDraft: (draftId: string) => api().discardQuickNoteDraft(draftId),
  discardStagedQuickNoteImage: (draftId: string, imageId: string) => api().discardStagedQuickNoteImage(draftId, imageId),
  convertQuickNote: (quickNoteId: string, notebookId: string) => api().convertQuickNote(quickNoteId, notebookId),
  syncQuickNote: (id: string) => api().syncQuickNote(id),
  listQuickNoteTrash: () => api().listQuickNoteTrash(),
  readTrashQuickNote: (id: string) => api().readTrashQuickNote(id),
  restoreQuickNote: (id: string) => api().restoreQuickNote(id),
  purgeQuickNote: (id: string) => api().purgeQuickNote(id),
  listMissingQuickNotes: () => api().listMissingQuickNotes(),
  restoreMissingQuickNoteFromCloud: (id: string) => api().restoreMissingQuickNoteFromCloud(id),
  restoreMissingQuickNoteFromText: (id: string) => api().restoreMissingQuickNoteFromText(id),
  purgeMissingQuickNote: (id: string) => api().purgeMissingQuickNote(id),
  getS3GcSettings: () => api().getS3GcSettings(),
  saveS3GcSettings: (settings: S3GcSettings) => api().saveS3GcSettings(settings),
  listS3GcLog: () => api().listS3GcLog(),
  runDataHealthCheck: () => api().runDataHealthCheck(),
  readAppLog: (opts: { keyword?: string; maxLines?: number; context?: number }) => api().readAppLog(opts),
  getSystemInfo: () => api().getSystemInfo(),
  updateGetState: () => api().updateGetState(),
  updateCheck: () => api().updateCheck(),
  updateDownload: () => api().updateDownload(),
  updateOpenFile: () => api().updateOpenFile(),
  updateOpenReleasePage: () => api().updateOpenReleasePage(),
  updateGetSettings: () => api().updateGetSettings(),
  updateSetSettings: (patch: UpdateSettingsPatch) => api().updateSetSettings(patch),
  updateIgnoreVersion: (version: string) => api().updateIgnoreVersion(version),
  onUpdateState: (callback: (state: UpdateState) => void) => api().onUpdateState(callback),
  portableExportStatus: () => api().portableExportStatus(),
  portableExportPickDir: () => api().portableExportPickDir(),
  portableExportRun: () => api().portableExportRun(),
  onPortableExportProgress: (callback: (progress: PortableExportProgress) => void) => api().onPortableExportProgress(callback),
  revealDataFolder: (kind: import("./types").DataFolderKind) => api().revealDataFolder(kind),
  boardMaterials: <T = unknown>(request: import("../core/boardMaterialFile").BoardMaterialsRequest): Promise<T> => api().boardMaterials(request) as Promise<T>,
  runS3DeepCleanup: (dryRun: boolean, ignoreRetention = false) => api().runS3DeepCleanup(dryRun, ignoreRetention),
  getTrashReminder: () => api().getTrashReminder(),
  listSyncConflicts: () => api().listSyncConflicts(),
  ackSyncConflicts: (ids?: string[]) => api().ackSyncConflicts(ids),
  restoreSyncConflict: (id: string) => api().restoreSyncConflict(id),
  listNoteTagLinks: () => api().listNoteTagLinks(),
  setNoteTags: (noteId: string, tagIds: string[]) => api().setNoteTags(noteId, tagIds),
  getSafeModeState: () => api().getSafeModeState(),
  exitSafeMode: () => api().exitSafeMode(),
  copySafeModeDiagnostics: () => api().copySafeModeDiagnostics(),
  getWebStatus: () => api().getWebStatus(),
  setWebEnabled: (enabled: boolean) => api().setWebEnabled(enabled),
  openWebClient: () => api().openWebClient(),
  onSyncProgress: (callback: (progress: SyncProgress) => void) => api().onSyncProgress(callback),
  onPendingSummaryChanged: (callback: (summary: import("./types").SyncPendingSummary) => void) => api().onPendingSummaryChanged(callback),
  onLibraryChanged: (callback: (detail: { channel?: string }) => void) => api().onLibraryChanged(callback),
  // 老主进程 / 老 preload 没有这个通道时返回空订阅（dev HMR 期间主进程尚未重启也不会抛 TypeError）。
  onNoteBodyChanged: (callback: (detail: import("./types").NoteBodyChangedDetail) => void) => {
    const host = api();
    if (typeof host.onNoteBodyChanged !== "function") return () => {};
    return host.onNoteBodyChanged(callback);
  },
  onWindowFullscreen: (callback: (fullscreen: boolean) => void) => api().onWindowFullscreen(callback),
  setTitleBarOverlayScheme: (scheme: "light" | "dark") => { api().setTitleBarOverlayScheme?.(scheme); },
  onOpenSettings: (callback: () => void) => api().onOpenSettings(callback),
};