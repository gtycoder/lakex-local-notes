import { assetThumbWidthFor, localAssetHttpUrl, withAssetWidth } from "../core/assetUrl.js";

/**
 * 本地资源服务器端口（可由主进程 LAKE_ASSET_PORT 覆盖，多端同机双开用）。
 */
export const ASSET_PORT: number =
  (typeof window !== "undefined" && (window as { lakeNative?: { assetPort?: number } }).lakeNative?.assetPort) || 19876;

/**
 * 按 **CSS 显示宽度**选缩略图档位（自动乘 DPR，上限 3×）。
 *
 * 放在 `src/lib` 而不是 `src/core`：它要读 `devicePixelRatio`（DOM 依赖），core 层禁止 DOM。
 * 渲染层统一入口——别在各调用点自己读 `devicePixelRatio`，否则同一台机器上不同面板会选出不同档位。
 * 入参是 CSS px（`getBoundingClientRect().width` 或 CSS 里写死的显示宽度）。
 * 超过档位表上限返回 null = 用原图（此时多半是"面太大、缩了也不划算"）。
 */
export function assetThumbWidthForCss(cssWidth: number): number | null {
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  return assetThumbWidthFor(cssWidth * dpr);
}

/** 本地资源服务器 Origin。 */
export const ASSET_ORIGIN = `http://127.0.0.1:${ASSET_PORT}`;

export const LOCAL_ASSET_PREFIX = `${ASSET_ORIGIN}/`;

type RuntimeAssetTokenSource = { getToken?: () => string };

function currentAssetToken(): string {
  if (typeof window === "undefined") return "";
  return (
    (window as { lakeAssetToken?: RuntimeAssetTokenSource }).lakeAssetToken?.getToken?.() ??
    (window as { lakeNative?: { assetToken?: string } }).lakeNative?.assetToken ??
    ""
  );
}

/** 资产服务器访问令牌（每次启动随机）：CORS 拉取 ?base64=1 时需附带。 */
export function assetToken(): string {
  return currentAssetToken();
}

const LOCAL_ASSET_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * 把**任意端口**的本机资产 URL 归一到当前实例的资产 origin（261209）。
 *
 * 为什么要归一：正文/卡值里存的是绝对 URL；开发实例常用 LAKE_ASSET_PORT 换端口（正式端占着 19876），
 * 文档同步到另一端后端口不一致 ⇒ 图片裂。归一发生在**渲染/预览**层，不改文档内容、不产生脏标记；
 * 生产两端都是 19876 时是 no-op。非本机地址（http(s) 外链、data:、blob:）原样返回。
 */
export function normalizeLocalAssetUrl(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (!LOCAL_ASSET_HOSTS.has(parsed.hostname)) return url;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
    return ASSET_ORIGIN + parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return url;
  }
}

/** Adds the runtime token to a direct local asset URL (quick-note thumbnails, previews). */
export function withAssetAccessToken(url: string): string {
  const token = currentAssetToken();
  const normalized = normalizeLocalAssetUrl(url);
  if (!token) return normalized;
  try {
    const parsed = new URL(normalized);
    if (parsed.origin !== ASSET_ORIGIN) return normalized;
    parsed.searchParams.set("token", token);
    return parsed.toString();
  } catch {
    return normalized;
  }
}

const LOCAL_ASSET_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s"'<>)]*/g;

/** 本机资产文件名的磁盘形态（与 core/assetNaming 的 ASSET_NAME_RE 同口径，单独一份避免全局 regex lastIndex）。 */
const ASSET_FILENAME_RE = /\d{13}_[0-9a-f]{8}\.[a-z0-9]{1,10}$/;

/**
 * 正文里的本机资产 URL → 统一端口。
 *
 * 只动「本机 origin + 末段是资产磁盘名」的 URL；用户正文里贴的其它本机链接（如 127.0.0.1:8080/foo）
 * 一律不动，避免把普通链接改写坏。
 */
function mapOneAssetUrl(raw: string, map: (url: URL) => string): string {
  try {
    const url = new URL(raw);
    if (!LOCAL_ASSET_HOSTS.has(url.hostname)) return raw;
    const filename = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    if (!ASSET_FILENAME_RE.test(filename)) return raw;
    return map(url);
  } catch {
    return raw;
  }
}

/**
 * 处理两类落点：
 * ① 正文里裸写的本机资产 URL；
 * ② 内核卡值 `value="data:<percent-encoded JSON>"` —— 内核图片/附件卡的 src 就在里面（URL 被编码，
 *    裸 URL 正则匹配不到，这正是「普通图片卡跨端口裂图」的根因）。
 * 编码值只在**确实命中**时才 decode→map→encode，避免无谓的内容改写。
 */
function mapLocalAssetUrls(content: string, map: (url: URL) => string, mapEncoded: (url: URL) => string = map): string {
  const mapped = content.replace(LOCAL_ASSET_URL_RE, (raw) => mapOneAssetUrl(raw, map));
  return mapped.replace(/value="data:([^"]+)"/g, (whole, encoded) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      return whole;
    }
    const next = decoded.replace(LOCAL_ASSET_URL_RE, (raw) => mapOneAssetUrl(raw, mapEncoded));
    if (next === decoded) return whole;
    return 'value="data:' + encodeURIComponent(next) + '"';
  });
}

/** 规范资产 origin：打包桌面与 Android 都是 19876；正文一律以它落盘，读取时再映射到当前实例端口。 */
export const CANONICAL_ASSET_ORIGIN = "http://127.0.0.1:19876";

/**
 * 载入正文时：本机资产 URL 归一到**当前实例**端口（dev 用 19877/自定义端口也能显示），并注入运行期 token。
 * 只改编辑器内存中的内容；保存时由 stripAssetAccessToken 写回规范端口。
 */
export function addAssetAccessToken(content: string): string {
  const token = currentAssetToken();
  const toCurrent = (url: URL): string => new URL(ASSET_ORIGIN + url.pathname + url.search + url.hash).toString();
  const toCurrentWithToken = (url: URL): string => {
    const next = new URL(ASSET_ORIGIN + url.pathname + url.search + url.hash);
    if (token) next.searchParams.set("token", token);
    return next.toString();
  };
  // 卡值里的 URL **不注入 token**：卡值会被内核原样回写/导出，token 是运行期凭据，不该进卡值。
  return mapLocalAssetUrls(content, toCurrentWithToken, toCurrent);
}

/** 可走资产服务缩略的图片后缀（与 Android AssetServer.isThumbResizable / 桌面 isThumbResizable 对齐；GIF/SVG 不缩）。 */
const LOCAL_IMAGE_THUMB_EXT_RE = /\.(png|jpe?g|webp)$/i;

/**
 * 【task-26】给**本地资产 + 可缩图片**的显示 URL 加离散缩略档位；其余一律原样返回。
 * - 只认 `ASSET_ORIGIN`（桌面/Android 资产服务），`lake-asset://`/外部 URL/data/blob 都不动；
 * - 保留 token/其它 query（由 withAssetWidth 负责），不会冲掉渲染层注入的访问令牌；
 * - 只用于**显示**（内核 onBeforeRenderImage 出口），不写回正文/模型。
 */
export function withLocalImageThumb(src: string, width: number): string {
  if (!Number.isFinite(width) || width <= 0) return src;
  if (!src.startsWith(LOCAL_ASSET_PREFIX)) return src;
  try {
    const parsed = new URL(src);
    if (!LOCAL_IMAGE_THUMB_EXT_RE.test(parsed.pathname)) return src;
  } catch {
    return src;
  }
  return withAssetWidth(src, width);
}


/**
 * 本地资产**显示** URL 的单一组合（D-08 收口：历史上 4 处私有拼接、组合顺序还各不相同，
 * 见 docs/audit-261125/02-desktop-ui.md D-08）：
 *   canonical URL（localAssetHttpUrl）→ `?w=` 缩略档位（withAssetWidth）→ 运行期访问令牌（withAssetAccessToken）。
 *
 * `width` = **离散缩略档位**（`?w=` 值；null = 原图）。CSS 像素 → 档位的换算走 [assetThumbWidthForCss]，
 * 在调用点做（如 bitableAssetUrl 的 cssPx 入口语义就留在那里）。
 * 顺序不能反：token 是运行期注入的临时凭据，必须在最外层（保存/前端缓存前好剥）。
 * 只用于**显示**，不写回正文/模型。
 */
export function localAssetDisplaySrc(noteId: string, filename: string, width: number | null): string {
  const base = localAssetHttpUrl(noteId, filename, { port: ASSET_PORT });
  return withAssetAccessToken(withAssetWidth(base, width));
}

/**
 * 保存/缓存前：去掉运行期 token，并把本机资产 URL 写回**规范端口 19876**。
 * 这样大纲/正文的 contentHash 在各端口实例之间一致（dev 写 19877 也不会把端口带进 S3）。
 */
export function stripAssetAccessToken(content: string): string {
  const toCanonical = (url: URL): string => {
    const next = new URL(CANONICAL_ASSET_ORIGIN + url.pathname + url.search + url.hash);
    next.searchParams.delete("token");
    return next.toString();
  };
  return mapLocalAssetUrls(content, toCanonical, toCanonical);
}
