/**
 * 远端图片下载的 Referer 候选（261209：少数派/知乎等 CDN 的防盗链只认「有没有 Referer」，
 * 不带就 403；实测 cdnfile.sspai.com 带任意 Referer 都放行）。
 *
 * 候选顺序（逐个试，最后退回「不带」由调用方决定）：
 *   ① 站点根（eTLD+1）：cdnfile.sspai.com/... → https://sspai.com/
 *   ② 图片域名自身 origin：https://cdnfile.sspai.com/（覆盖「只认自己域名 Referer」的 CDN）
 *   ③ 由调用方退回无 Referer（保住改前能下载的站点）
 *
 * 为什么不用完整页面地址：粘贴管线只拿到图片 URL，拿不到来源页；站点根/自身 origin 是对
 * 「存在性校验」与「只放行本站」两类防盗链最通用的猜测。拿不到就少一个候选，不影响 SSRF 判定。
 */
const SECOND_LEVEL_LABELS = new Set(["com", "co", "net", "org", "gov", "edu", "ac", "or", "ne", "go"]);

interface ParsedImageUrl {
  url: URL;
  host: string;
}

function parseImageUrl(raw: string): ParsedImageUrl | null {
  let url: URL;
  try {
    url = new URL(raw.startsWith("//") ? "https:" + raw : raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.replace(/\.$/, "");
  if (!host || host === "localhost") return null;
  // IPv4 / IPv6（URL.hostname 的 IPv6 带方括号）没有「站点根」语义
  if (host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return { url, host };
}

/** 站点根（eTLD+1）：两级后缀（co.uk / com.cn）保留三段。 */
function siteRootOf(host: string): string | null {
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1].toLowerCase();
  const second = labels[labels.length - 2].toLowerCase();
  const take = tld.length === 2 && SECOND_LEVEL_LABELS.has(second) && labels.length >= 3 ? 3 : 2;
  return labels.slice(-take).join(".");
}

function withPort(url: URL, host: string): string {
  return url.protocol + "//" + host + (url.port ? ":" + url.port : "") + "/";
}

/**
 * 站点专属 Referer 覆盖（host 后缀 → 首选 Referer）。
 *
 * 微信公众号图片（261210 现场）：图片在 qpic.cn 上，但「站点根」qpic.cn 会被判成盗链，
 * 服务端返回 **HTTP 200 + 140×140「此图片来自微信公众平台，未经允许不可引用」占位图**
 * （不是 403，所以普通的 403 降级救不了）；带文章页 Referer https://mp.weixin.qq.com/ 才给真图。
 */
const REFERER_OVERRIDES: ReadonlyArray<{ suffix: RegExp; referer: string }> = [
  { suffix: /(^|\.)qpic\.cn$/i, referer: "https://mp.weixin.qq.com/" },
];

function overrideRefererOf(host: string): string | null {
  const match = REFERER_OVERRIDES.find((entry) => entry.suffix.test(host));
  return match ? match.referer : null;
}

/** 按优先级返回 Referer 候选（去重；空数组 = 没有可推断的站点根，调用方直接不带 Referer）。 */
export function imageRefererCandidates(raw: string): string[] {
  const parsed = parseImageUrl(raw);
  if (!parsed) return [];
  const site = siteRootOf(parsed.host);
  const candidates: string[] = [];
  const override = overrideRefererOf(parsed.host);
  if (override) {
    // 站点专属覆盖命中时**只给这一档**：qpic.cn 的站点根/图片 origin 都会触发微信「占位图」，
    // 而「不带 Referer」实测能拿真图（思源同口径：无 originalURL 时不发 Referer）。
    return [override];
  }
  if (site && site !== parsed.host) candidates.push(withPort(parsed.url, site));
  candidates.push(withPort(parsed.url, parsed.host));
  return [...new Set(candidates)];
}

/** 兼容入口：首选候选（站点根），没有则 null。 */
export function refererForImageUrl(raw: string): string | null {
  return imageRefererCandidates(raw)[0] ?? null;
}
