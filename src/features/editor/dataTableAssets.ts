/**
 * 「内联数据表卡」附件上传/引用层（桌面，261209）。
 *
 * 职责：把用户**粘贴 / 拖入 / 选择**到的 File 字节交给**宿主文档**的资产管线
 * （`native.uploadResource({ bytes, filename }, noteId)` → `note-assets/{noteId}/<磁盘名>`），
 * 只把引用 `{ filename, url, name, size, mime }` 交回卡 UI；卡值里**绝不存字节**。
 *
 * 边界（不做什么）：
 * - 不自己写文件、不 base64 内嵌、不用别的 noteId：字节必须落在**本篇文档**的资产目录，
 *   否则 S3 资产声明（按正文 `extractAssetRefs` 的文件名正则扫描）扫不到、同步/GC 都会把它当孤儿；
 * - 不做跨文档粘贴的资产复制（后续阶段）、不做同名/同内容去重（**调用方负责**：同名不同内容必须都保留）；
 * - 不做移动端分支：移动端 `window.lakeNative` 同签名，但本层只保证桌面。
 *
 * 关键约定（坑）：
 * - `filename` = **磁盘名**（canonical URL 末段，形如 `{13位时间戳}_{8位hex}.{ext}`）：
 *   卡的引用、S3 声明、GC 保护全靠它。**不要**拿 `uploadResource` 返回的 `filename` 字段当磁盘名——
 *   主进程对**附件**返回的是（清洗过的）展示名、只有对图片才返回磁盘名 ⇒ 本层一律以 URL 末段为准。
 * - `name` = 用户原始文件名（只做展示；主进程落盘时会自行清洗展示名）。
 * - 单文件上限 25 MiB（= 附件默认上限）：超限/空文件**在渲染层直接拒**、不读字节、不调 IPC。
 *
 * 错误策略（已定）：**聚合不抛** —— 返回 `{ refs, failures }`。单个文件失败只进 `failures`，
 * 绝不阻断同批其它文件；只有调用参数本身非法（`noteId` 为空）才同步抛 `Error`。
 */
import { DEFAULT_MAX_ATTACHMENT_BYTES } from "../../core/storeLimits";
import { extOf, isImageExtension } from "../../core/assetNaming";
import { parseLocalAssetUrl } from "../../core/assetUrl";
import { formatAttachmentSize } from "../../lib/attachmentLimit";
import { native } from "../../lib/native";
import type { ResourceUploadOutput } from "../../lib/types";

/**
 * 单文件上限（25 MiB）。
 * 刻意与用户可配置的附件上限（`settings.maxAttachmentBytes`，25/50/100 MiB）解耦：
 * 本层是**卡片引用**入口，按需求固定 25 MiB；要改为跟随设置，把这里换成
 * `effectiveAttachmentLimitBytes()` 即可（其余逻辑不动）。
 */
export const DATA_TABLE_MAX_FILE_BYTES = DEFAULT_MAX_ATTACHMENT_BYTES;

/**
 * 卡值里存的**资产引用**（只存引用，不存字节）。
 * 形状与 Lake 文件卡（`src/name/size`）对齐，额外带 canonical URL 与 MIME 便于预览分流。
 */
export interface DataTableAssetRef {
  /** **磁盘名**（`note-assets/{noteId}/` 下的真实文件名）：引用/同步声明/GC 的唯一依据。 */
  filename: string;
  /** canonical 本地资产 URL（`http://127.0.0.1:{port}/{noteId}/{filename}`）。 */
  url: string;
  /** 展示名 = 用户上传时的原始文件名。 */
  name: string;
  /** 字节数。 */
  size: number;
  /** MIME（主进程嗅探/按磁盘名推导；缺省 = 未知）。 */
  mime?: string;
}

/** 失败类别：UI 可据此选提示样式（`empty`/`too-large` 是本地预检，`upload-failed` 是 IPC 失败）。 */
export type DataTableAssetFailureCode = "empty" | "too-large" | "upload-failed";

/** 单个文件的失败项（`message` 已是可直接展示的中文可读原因）。 */
export interface DataTableAssetFailure {
  /** 展示名（用户原始文件名；空文件名回落「附件」）。 */
  name: string;
  code: DataTableAssetFailureCode;
  message: string;
}

/** 一批上传的聚合结果：`refs` 与 `failures` 互斥完备（每个输入文件恰好进其中一个）。 */
export interface DataTableUploadResult {
  refs: DataTableAssetRef[];
  failures: DataTableAssetFailure[];
}

/**
 * 逐个上传一组文件到**本篇文档**的资产目录，返回引用与逐文件失败。
 *
 * - 顺序上传：同一时刻只持有一个文件的 `arrayBuffer`，拖入几十个文件也不会同时驻留内存；
 * - 空文件 / 单文件 > 25 MiB：本地直接拒（不读字节、不调 IPC），其余文件照常上传；
 * - 同名/同内容**不去重**（同一批里两次传同一个 File = 两次落盘，调用方按需去重）；
 * - 单个文件读字节或 IPC 失败：记入 `failures`，继续处理后续文件。
 *
 * @param files 任意可迭代的 File（可以是 `FileList` 转出来的数组）
 * @param noteId 宿主文档 id —— 字节只会落进 `note-assets/{noteId}/`
 * @throws 仅当 `noteId` 非法（空/非字符串）时抛错（这是调用方编程错误，不是单文件失败）
 */
export async function uploadDataTableFiles(
  files: Iterable<File>,
  noteId: string,
): Promise<DataTableUploadResult> {
  if (typeof noteId !== "string" || noteId.trim() === "") {
    throw new Error("数据表附件上传缺少文档 id（noteId）");
  }
  const refs: DataTableAssetRef[] = [];
  const failures: DataTableAssetFailure[] = [];
  for (const file of files) {
    const name = displayNameOf(file);
    const precheck = sizeFailureOf(file?.size, name);
    if (precheck) {
      failures.push(precheck);
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // File.size 可被构造方伪造（拖入/粘贴的真实文件一般不会），以实际读到字节为准再判一次。
      const recheck = sizeFailureOf(bytes.byteLength, name);
      if (recheck) {
        failures.push(recheck);
        continue;
      }
      const uploaded = await native.uploadResource({ bytes, filename: requestFilenameOf(file, name) }, noteId);
      const ref = refOf(uploaded, name, bytes.byteLength);
      if (!ref) {
        failures.push({
          name,
          code: "upload-failed",
          message: `“${name}”上传失败：宿主没有返回本地资产地址`,
        });
        continue;
      }
      refs.push(ref);
    } catch (error) {
      failures.push({ name, code: "upload-failed", message: uploadFailureMessage(name, error) });
    }
  }
  return { refs, failures };
}

/**
 * 剪贴板事件里的文件（图片 + 附件都收，只看 `clipboardData.files`；空/缺省返回 `[]`）。
 * 纯读取：不改事件、不 preventDefault（是否接管由调用方决定）。
 */
export function collectClipboardFiles(event: ClipboardEvent): File[] {
  return toFileArray(event?.clipboardData?.files);
}

/**
 * 拖放事件里的文件（图片 + 附件都收，只看 `dataTransfer.files`）。
 * 刻意**不**回退到 `dataTransfer.items`：items 会把「拖入的网页片段/文字」也算进来，
 * 而本层只处理真实文件。空/缺省返回 `[]`。
 */
export function collectDropFiles(event: DragEvent): File[] {
  return toFileArray(event?.dataTransfer?.files);
}

/**
 * 弹系统文件选择框（临时 `<input type="file" multiple>`），选完 resolve。
 * - 取消返回 `[]`（Chromium 的 `cancel` 事件 + 窗口 focus 兜底，与 ink/移动端 picker 同一套；
 *   否则 await 可能永不落地）；
 * - 用完移除 input（不在 DOM 里留垃圾）。
 *
 * @param accept 可选 accept 过滤（如 `"image/*,.pdf"`）；不传 = 不过滤
 */
export function pickDataTableFiles(accept?: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (accept) input.accept = accept;
    input.style.display = "none";
    let done = false;
    const finish = (files: File[]): void => {
      if (done) return;
      done = true;
      window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(files);
    };
    const onFocus = (): void => {
      // 回到前台后给 change 一点时间；仍没有文件 = 用户取消
      window.setTimeout(() => finish(toFileArray(input.files)), 300);
    };
    input.addEventListener("change", () => finish(toFileArray(input.files)));
    input.addEventListener("cancel", () => finish([]));
    window.addEventListener("focus", onFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

/**
 * 引用是否指向图片（**扩展名判断**，复用 `core/assetNaming` 的 `ASSET_IMAGE_EXTS`）。
 * 判据固定用磁盘名 `filename`：磁盘名的扩展名由主进程按字节嗅探/原名归一化生成（小写），
 * 比展示名 `name` 可靠。
 */
export function isDataTableImageRef(ref: Pick<DataTableAssetRef, "filename">): boolean {
  return isImageExtension(extOf(ref.filename));
}

/**
 * 从引用数组里移除指定**磁盘名**（`ref.filename`，不是展示名）的条目，返回新数组。
 * 纯函数：不修改入参；未命中返回内容相同的新数组。
 */
export function removeDataTableAsset(
  refs: readonly DataTableAssetRef[],
  filename: string,
): DataTableAssetRef[] {
  return refs.filter((ref) => ref.filename !== filename);
}

// ---- 内部工具（不导出）----

/** `DataTransfer.files` / `FileList` / 数组 → File[]（兼容测试里的最小事件对象）。 */
function toFileArray(files: ArrayLike<File> | null | undefined): File[] {
  if (!files) return [];
  return Array.from(files);
}

/** 展示名 = 用户原始文件名（去首尾空白；空名回落「附件」）。 */
function displayNameOf(file: Pick<File, "name">): string {
  const raw = typeof file?.name === "string" ? file.name.trim() : "";
  return raw || "附件";
}

/** 交给 IPC 的 filename：优先原始文件名（主进程据此定扩展名/展示名），空名用展示名兜底。 */
function requestFilenameOf(file: Pick<File, "name">, displayName: string): string {
  return typeof file?.name === "string" && file.name.trim() !== "" ? file.name : displayName;
}

/** 体积预检：0 字节 / 超过上限 → 可读失败项；`size` 非法时返回 null（交给实际字节复核）。 */
function sizeFailureOf(size: unknown, name: string): DataTableAssetFailure | null {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
  if (size === 0) {
    return { name, code: "empty", message: `“${name}”是空文件（0 字节），没有可上传的内容` };
  }
  if (size > DATA_TABLE_MAX_FILE_BYTES) {
    return { name, code: "too-large", message: tooLargeMessage(name, size) };
  }
  return null;
}

/**
 * 超限文案：常规情况用人类可读体积；**刚好超一点**时两个体积都会被四舍五入成同一个
 * 「25 MiB」⇒ 补精确字节数，避免出现「25 MiB 超过 25 MiB 上限」这种看不懂的提示。
 */
function tooLargeMessage(name: string, size: number): string {
  const limitText = formatAttachmentSize(DATA_TABLE_MAX_FILE_BYTES);
  const sizeText = formatAttachmentSize(size);
  if (sizeText === limitText) return `“${name}”超过单文件 ${limitText} 上限（${size} 字节）`;
  return `“${name}”为 ${sizeText}，超过单文件 ${limitText} 上限`;
}

/**
 * IPC 结果 → 卡值引用。`filename` 只认 canonical URL 末段（= 磁盘名）；不是本地资产地址 ⇒ null
 * （宁可报失败，也不往卡里写一个「看着能用、实际 404」的引用）。
 */
function refOf(
  uploaded: ResourceUploadOutput | null | undefined,
  displayName: string,
  readBytes: number,
): DataTableAssetRef | null {
  const url = typeof uploaded?.url === "string" ? uploaded.url : "";
  const local = parseLocalAssetUrl(url);
  if (!local) return null;
  const size = typeof uploaded?.size === "number" && Number.isFinite(uploaded.size) && uploaded.size > 0
    ? uploaded.size
    : readBytes;
  const mime = typeof uploaded?.mimeType === "string" && uploaded.mimeType !== "" ? uploaded.mimeType : undefined;
  return {
    filename: local.filename,
    url,
    name: displayName,
    size,
    ...(mime ? { mime } : {}),
  };
}

/** 单文件失败文案：文件名 + 底层可读原因（主进程 AppError 的 message 已是中文）。 */
function uploadFailureMessage(name: string, error: unknown): string {
  const detail = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  return detail ? `“${name}”上传失败：${detail}` : `“${name}”上传失败`;
}
