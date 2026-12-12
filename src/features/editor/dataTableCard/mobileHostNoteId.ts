/**
 * 移动端宿主文档 id 的兜底解析（卡内附件上传 / 跨文档附件补全需要它）。
 *
 * 背景（261209 实测，emulator-5554）：
 * - 桌面 EditorTab 用 `data-note-id` 标宿主，移动端 DocumentEditor 没有这个属性（本次不改 src/mobile）；
 * - 内核编辑器实例也**不带** noteId（实测 `window.__mobileEditor` 的键里没有 noteId/getNoteId）；
 * - 而移动桥的 `uploadResource(bytes, noteId)` 必须带宿主 id，否则附件没有落点。
 *
 * 唯一可用判据 = 移动端标签存档：每个打开过的工作区都会把「当前活动文档 id」写到
 * `lakex-local-notes-mobile.tabs.<notebookId>.active`（单一来源
 * `src/mobile/notebook/tabSessionCleanup.ts` + `useNotebookTabs` 的持久化 effect）。
 *
 * 安全性（绝不把附件写进别的文档）：
 * - 恰好一个候选 ⇒ 直接用它（当前会话只开过一本笔记本，最常见）；
 * - 多个候选（本会话进过多本笔记本）⇒ 用当前文档标题（工作区顶栏 `.toolbar__title`）与
 *   `readNote(id).title` 做**唯一匹配**；匹配不出唯一候选就返回 undefined，由调用方给行内失败提示。
 *
 * 该模块不改 `src/mobile/**`：前缀字面量在这里镜像一份，护栏测试会读取移动端单一来源文件核对，
 * 前缀改动会直接红（防止静默失效）。
 */

/** 与 src/mobile/notebook/tabSessionCleanup.ts 的 MOBILE_TABS_KEY_PREFIX 同值（测试核对）。 */
export const MOBILE_TABS_KEY_PREFIX = "lakex-local-notes-mobile.tabs.";
/** 与 notebookTabsActiveStorageKey() 的后缀同值（测试核对）。 */
export const MOBILE_TABS_ACTIVE_SUFFIX = ".active";

type ReadableStorage = Pick<Storage, "length" | "key" | "getItem">;

/** 本会话打开过的笔记本的「活动文档 id」（去重、保持存储顺序）。 */
export function mobileActiveNoteIds(storage?: ReadableStorage): string[] {
  let target = storage;
  if (!target) {
    try {
      target = window.localStorage;
    } catch {
      return [];
    }
  }
  if (!target) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  try {
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key || !key.startsWith(MOBILE_TABS_KEY_PREFIX) || !key.endsWith(MOBILE_TABS_ACTIVE_SUFFIX)) continue;
      const value = target.getItem(key)?.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      ids.push(value);
    }
  } catch {
    return ids;
  }
  return ids;
}

export interface ResolveMobileHostNoteOptions {
  /** 已取到的候选（缺省读 localStorage；测试可注入）。 */
  ids?: string[];
  /** 当前文档标题（工作区顶栏的值）；多候选时用来唯一匹配。 */
  currentTitle?: string;
  /** 读某个候选文档的标题（移动桥 readNote；失败返回 undefined）。 */
  readTitle?: (id: string) => Promise<string | undefined>;
}

/**
 * 解析移动端宿主文档 id：单候选直接用；多候选按标题唯一匹配；**歧义/缺信息一律 undefined**。
 */
export async function resolveMobileHostNoteId(options: ResolveMobileHostNoteOptions = {}): Promise<string | undefined> {
  const ids = options.ids ?? mobileActiveNoteIds();
  if (ids.length === 0) return undefined;
  if (ids.length === 1) return ids[0];
  const currentTitle = options.currentTitle?.trim();
  if (!currentTitle || !options.readTitle) return undefined;
  const matched: string[] = [];
  for (const id of ids) {
    let title: string | undefined;
    try {
      title = await options.readTitle(id);
    } catch {
      title = undefined;
    }
    if (title?.trim() === currentTitle) matched.push(id);
  }
  return matched.length === 1 ? matched[0] : undefined;
}
