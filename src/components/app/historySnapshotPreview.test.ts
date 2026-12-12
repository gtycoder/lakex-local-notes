import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 历史快照「只读编辑器预览」护栏（260926）。
 *
 * 用户口径：快照里的表格图片/多维表图片/画板都要能看；可以挂只读编辑器，但**不要批量创建编辑器**
 * （所有快照共用一个槽位）。这三条都是易回归的集成约束，用源码级断言钉住（本仓惯例）：
 *  1. 三个编辑器都懒加载（预览与正式编辑共用分包，不给首屏加体积）；
 *  2. 一律 `readOnly` + `onChange` no-op（双保险：预览永不写盘）；
 *  3. 以 snapshotId 作 key ⇒ 切换快照重挂，**同一时刻只有一个实例**；
 *  4. 解析不了/编辑器失败 ⇒ 退回结构化摘要（不空白）。
 */
const SRC = readFileSync(new URL("./HistorySnapshotPreview.tsx", import.meta.url), "utf8");

describe("历史快照只读编辑器预览", () => {
  it("四个只读预览（三个编辑器 + 手写画布）都懒加载（不额外增加首屏体积）", () => {
    for (const mod of ["../../features/usheet/UniverSheetEditor", "../../features/bitable/BitableEditor", "../../features/board/BoardEditor", "../../features/ink/InkPreview"]) {
      expect(SRC).toContain(`import("${mod}")`);
    }
    expect((SRC.match(/lazy\(\(\) => import\(/g) ?? []).length).toBe(4);
  });

  it("261106 ink 分支：解析成功走只读画布 InkPreview（懒加载），解析失败仍走结构化统计", () => {
    // ink 不再固定"只出统计"：parseable 只对 doc 单独 false
    expect(SRC).toMatch(/const parseable = kind === "doc" \? false : !\(blocks\.length === 1 && blocks\[0\]\.type === "empty"\)/);
    expect(SRC).toMatch(/kind === "ink" \? \([\s\S]*?<InkPreview content=\{body\} \/>/);
    // 画布与其它只读编辑器共用同一个预览槽（不第二套容器）
    expect(SRC).toMatch(/<div className="history-editor-preview">[\s\S]*<InkPreview content=\{body\} \/>/);
  });

  it("一律只读 + onChange no-op（预览绝不写盘）", () => {
    // 三个编辑器各出现一次 readOnly 与 onChange={noop}
    expect((SRC.match(/readOnly onChange=\{noop\}/g) ?? []).length).toBe(3);
    expect(SRC).toMatch(/const noop = useMemo\(\(\) => \(\) => undefined, \[\]\)/);
  });

  it("以 snapshotId 作 key：切快照重挂，同一时刻只有一个编辑器实例", () => {
    expect(SRC).toMatch(/<Suspense key=\{snapshotId\}/);
    expect(SRC).toContain("snapshotId: number | string;");
    // 不允许出现"按快照列表批量渲染编辑器"的写法
    expect(SRC).not.toMatch(/snapshots\.map|history\.map/);
  });

  it("失败/坏正文退回结构化摘要（不留空白、不炸弹窗）", () => {
    expect(SRC).toContain("class PreviewErrorBoundary");
    expect(SRC).toMatch(/fallback=\{<StructuredBlocks blocks=\{blocks\} \/>\}/);
    expect(SRC).toMatch(/const parseable = kind === "doc" \? false : !\(blocks\.length === 1 && blocks\[0\]\.type === "empty"\)/);
    expect(SRC).toMatch(/kind === "board" \? \([\s\S]*?<BoardEditor[\s\S]*?\) : \([\s\S]*?<StructuredBlocks blocks=\{blocks\} \/>/);
  });

  it("预览里隐藏编辑器外壳（只读预览不要「半个编辑器」的观感）", () => {
    expect(SRC).toContain("showToolbar={false}");
    expect(SRC).toContain("chrome={false}");
    const usheet = readFileSync(new URL("../../features/usheet/UniverSheetEditor.tsx", import.meta.url), "utf8");
    const bitable = readFileSync(new URL("../../features/bitable/BitableEditor.tsx", import.meta.url), "utf8");
    expect(usheet).toMatch(/showToolbar\?: boolean;/);
    expect(usheet).toContain("toolbar: showToolbar");
    expect(bitable).toMatch(/chrome\?: boolean;/);
    // V01：视图页签栏按职责拆到 BitableViewBar，chrome 门控保持在同一位置
    expect(bitable).toMatch(/\{chrome && \(\s*<BitableViewBar/);
    expect(bitable).toMatch(/\{chrome && <div className="bt-toolbar">/);
  });
});

/**
 * 历史面板侧的护栏（260926 第二批优化）：
 *  ① doc 快照的 viewer **同实例复用**（切快照只 setDocument，不重建内核）；
 *  ② 打开面板即**预热**预览分包；
 *  ③ 标出"与当前版本一致"的快照；
 *  ④ ↑/↓ 切换快照，且只改列表自己的 scrollTop（`scrollIntoView` 会滚所有祖先，仓里踩过）。
 */
describe("历史面板：复用 / 预热 / 当前版本 / 键盘", () => {
  const PANEL = readFileSync(new URL("./HistoryPanel.tsx", import.meta.url), "utf8");
  const HOOK = readFileSync(new URL("../hooks/useHistorySnapshotViewer.ts", import.meta.url), "utf8");

  it("doc 快照 viewer 同实例复用（实现收口到 useReadOnlyKernelViewer）", () => {
    // 261112 R1：create/setDocument/destroy 的判据收口到 features/preview/useReadOnlyKernelViewer
    //（全仓唯一 createLakeDocument("viewer") 包装）。本 hook 只保留历史快照的契约：
    // key = noteId（切快照只 setDocument）+ 滚动容器 = 宿主节点。
    expect(HOOK).toContain("useReadOnlyKernelViewer({");
    expect(HOOK).toMatch(/key:\s*noteId/);
    expect(HOOK).toMatch(/scrollNode:\s*\(\)\s*=>\s*hostRef\.current/);
    // 行为（同实例只 setDocument / 换文档重建 / 卸载销毁 / token 必加）由
    // src/features/preview/useReadOnlyKernelViewer.render.test.tsx 钉住。
  });

  it("261106：四个 doc 预览入口共用 NoteDocPreview（唯一 hook 消费者），不再各自内联宿主", () => {
    const NOTE_DOC = readFileSync(new URL("./NoteDocPreview.tsx", import.meta.url), "utf8");
    expect(NOTE_DOC).toContain("useHistorySnapshotViewer({");
    // 预览统一阅读档：14px 基准（字号细节在 noteDocPreview.css）
    expect(NOTE_DOC).toContain("NOTE_DOC_PREVIEW_FONT_SIZE = 16");
    expect(NOTE_DOC).toContain("fontSize: NOTE_DOC_PREVIEW_FONT_SIZE");
    // 四个入口（回收站 / 历史面板 / 文档属性 / 标签空间）都只经 NoteDocPreview，不再各自持 ref + 调 hook
    for (const rel of [
      "./HistoryPanel.tsx",
      "./NoteInfoDialog.tsx",
      "./TrashPanel.tsx",
      "../../features/tags/TagPreviewBody.tsx",
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src, rel).toContain("NoteDocPreview");
      expect(src, rel).not.toContain("useHistorySnapshotViewer(");
    }
    // 回收站不再内联 createLakeDocument（内核只经 NoteDocPreview 进入预览）
    const TRASH = readFileSync(new URL("./TrashPanel.tsx", import.meta.url), "utf8");
    expect(TRASH).not.toContain("createLakeDocument");
  });

  it("打开面板即预热预览分包（用历史列表里的 kind）", () => {
    expect(PANEL).toContain("function prefetchPreviewChunk(kind: NoteKind)");
    expect(PANEL).toMatch(/import\("\.\.\/\.\.\/features\/usheet\/UniverSheetEditor"\)/);
    expect(PANEL).toMatch(/prefetchPreviewChunk\(nextHistory\[0\]\?\.kind \?\? "doc"\)/);
  });

  it("标出「当前」版本：拿当前正文 hash 与快照比（同内容只标最新一条）", () => {
    expect(PANEL).toMatch(/native\.getNoteInfo\(noteId\)/);
    // 261106 去重口径由另一任务收敛到 core/historyCurrent：面板只取「最新那条同 hash 快照」的 id
    expect(PANEL).toMatch(/pickCurrentHistorySnapshotId\(history, currentHash\)/);
    expect(PANEL).toMatch(/h\.id === currentSnapshotId/);
    expect(PANEL).toContain('title="正文与当前已保存版本一致');
  });

  it("↑/↓ 切换快照：只改列表自己的 scrollTop（不用 scrollIntoView）", () => {
    expect(PANEL).toMatch(/event\.key === "ArrowDown"/);
    expect(PANEL).toMatch(/event\.key === "ArrowUp"/);
    expect(PANEL).toMatch(/moveSelection\(1\)|moveSelection\(-1\)/);
    expect(PANEL).toContain("list.scrollTop -=");
    expect(PANEL).not.toMatch(/\.scrollIntoView\(/);
  });
});
/**
 * 261106 用户验收（二轮）：历史面板的「创建快照」**回到页签行 `.ln-tabs` 右侧**（用户截图红框处，
 * 不要放标题栏），并**与页签文字垂直居中**。几何不在这里写死：kit 原语 `.ln-tabs__action` 负责
 * `align-self:center` + 次级按钮高度，面板只按原语组合（ln-btn ln-btn--secondary + Camera 14）。
 */
describe("历史面板：创建快照按钮（页签行右侧 / 垂直居中）", () => {
  const PANEL = readFileSync(new URL("./HistoryPanel.tsx", import.meta.url), "utf8");
  const LAYOUT = readFileSync(new URL("../../styles/kit.css", import.meta.url), "utf8");

  it("按钮在页签行 .ln-tabs 内、track 右侧（不在标题栏）", () => {
    const tabsStart = PANEL.indexOf('<div className="ln-tabs history-panel-tabs">');
    const tabsEnd = PANEL.indexOf("</div>", PANEL.indexOf('<div className="ln-tabs__track"', tabsStart));
    expect(tabsStart).toBeGreaterThanOrEqual(0);
    const tabsHead = PANEL.slice(tabsStart, tabsEnd);
    expect(tabsHead).toContain('<div className="ln-tabs__track"');
    // header 里不再挂动作容器
    const header = PANEL.slice(PANEL.indexOf('<header className="floating-dialog-header"'), PANEL.indexOf("</header>"));
    expect(header).not.toContain("创建快照");
    expect(header).not.toContain("panel-actions");
    // 动作位置：`</div>`（track 结束）之后、`.ln-tabs` 收尾之前
    const actionAt = PANEL.indexOf("ln-tabs__action", tabsStart);
    expect(actionAt).toBeGreaterThan(tabsEnd - 20);
  });

  it("垂直居中：kit 的 .ln-tabs__action 带 align-self:center（页签行是 align-items:stretch）", () => {
    expect(LAYOUT).toMatch(/\.ln-tabs__action \{ align-self: center; height: var\(--lake-ctl-h-sm\); \}/);
  });

  it("按钮走 kit 次级原语 + Camera 图标 14；「未引用文件」页签下隐藏", () => {
    // 261209 D3：说明改由 Tooltip 承载（原生 title 摘除），按钮本体与 kit 原语不变。
    expect(PANEL).toContain('<Tooltip label="手动创建快照"><button className="ln-btn ln-btn--secondary ln-tabs__action" onClick={() => void createSnapshot()}>');
    expect(PANEL).toContain('<Camera size={14} /> 创建快照');
    expect(PANEL).toMatch(/\{tab === "history" && \(\s*<Tooltip label="手动创建快照"><button className="ln-btn ln-btn--secondary ln-tabs__action"/);
  });
});
