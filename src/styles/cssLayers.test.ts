/**
 * 壳层 CSS「多层覆盖」防回归围栏（260915）。
 *
 * 背景：这个项目的样式是分层加载的（基础骨架 → 思源主题/组件 → 壳层打磨层），
 * 同一个 (选择器, 属性) 经常被写 2~8 次，谁赢取决于加载顺序 + !important：
 * 改一处要同时改几个文件，跨宽度/跨主题还会"另一边没跟上"（用户报过多次）。
 * §2.40/§2.41 已把这类重复清过一轮，这条用例负责**不让它再长回来**：
 *   · 每个文件的声明总数、以及「同一 (选择器, 属性) 被写≥2 次」的组数，都不得**超过**记录值；
 *   · 减少（清理）随时允许 —— 那正是我们想要的方向。
 * 基线数字来自 260915 清理后的实测值；清理得更多时，顺手把基线调小即可。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..");

/** 我们自己的样式文件（不含 vendor：lakex 包内样式）。260923 W2：src/b3/** 已整体下线（含 AGPL 思源移植层）。 */
const FILES = [
  "styles/index.css",   // UI 重设计 P1：单入口，只 @layer 声明 + @import 编排（0 声明）
  "styles/compat.css",  // P7-b：桌面兼容层（从 b3 收编的承重规则 + 仍在用的思源类）
  "styles/a11y.css",    // P7-e：无障碍最高层（reduced-motion 契约，靠层序取胜）
  "features/attachment/attachment-preview.css", "features/editor/image-lightbox.css", "features/outline/outline.css",
  "features/editor/selectionToolbar/selectionToolbar.css",
  "features/editor/splitView.css",   // 261008：文档分屏布局（两列 grid + 分隔条定位 + 右栏控件）
  "features/usheet/usheetEditor.css",   // 261009：Univer 表格（kind=usheet）编辑器容器（分包自有样式）
  "components/ui/colorPalette.css",   // 261008：统一选色盘（从多维表 CSS 移出，表格/多维表共用）
  "components/ui/nodeIcon.css",   // 目录节点图标：彩色底块 + 线性轮廓、选择器色板/网格
  "components/app/historySnapshotPreview.css",
  "components/app/noteDocPreview.css",   // 261106：文档只读预览统一排版作用域（NoteDocPreview）
  // 261107：此前漏登记的 6 个桌面自有 CSS（421 声明，完全在棘轮外）——先登记冻结，再只降
  "components/app/noteTagRow.css", "components/app/sidebarPinned.css", "components/app/sidebarTagFilter.css",
  "components/app/syncConflictsPanel.css", "features/editor/aiAssistantCard.css", "features/tags/tags.css",
  "features/diary/diary.css",   // 261109：日记空间（左 280 年月栏 + 主区复用 EditorTab）版面；与 tags.css 同档
  "features/bitable/bitableEditor.css",
  "features/bitable/bitableViewport.css",   // 主表/关联选择器共用的窗口结构，不复制视觉原语
  "features/bitable/bitableViews.css",   // V01：视图层（视图页签/回退提示），按职责从 bitableEditor 分出
  "features/bitable/bitableFieldCells.css",   // T02A：布尔/链接/评分/进度 单元格样式
  "features/bitable/bitableKanbanView.css",   // V02：看板视图样式
  "features/bitable/bitableGalleryView.css",   // V03：画册视图样式
  "features/bitable/bitableCalendarView.css",   // V04：日历视图样式
  "features/bitable/bitableFormView.css",   // 表单双模（编辑/预览）样式
  "features/bitable/bitableRelationPicker.css",   // 关联记录选择器（260929：全局大弹窗）
  "features/bitable/bitableFileIcon.css",   // 260930：附件「文档类型」图标 + hover 名称气泡
  "features/bitable/bitableAiField.css",   // 261003：AI 字段（单元格状态 + 字段配置 + 整列生成对话框）
  "features/bitable/bitableMarkdown.css",
  "features/bitable/bitableExpandPreview.css",   // 261008：展开预览正文（MD/AI 字段）比表正文大半档
  "features/editor/noteRefCard.css",   // 261008：「文档引用」自定义卡（R2）本卡特有布局
  "features/editor/lockedTextCard.css",   // 261023：「加密文本」卡（lake-locked-text）本卡特有布局
  "features/editor/dataTableCard.css",   // 261209：内联数据表卡 P1（表格/看板/画册 + 附件单元格）本卡版面；261209 移动端只读窄屏适配（body.lake-mobile 作用域）
  "features/editor/noteRefCardActions.css",   // 261008：引用卡的动条浮层 + 编辑浮层（几何全部复用内核 .ne-card-toolbar / .ne-link-editor）
  "components/ui/markdown/markdown.css",
  "features/ai/aiDialogParts.css",
  "features/aiWriting/aiWriting.css",   // 261109：AI 写作空间（桌面本地空间；整页两栏 + 输入卡 + 消息）
  "features/aiWriting/aiAnswerViewer.css",   // 261109：AI 答案的内核只读渲染（故意未分层：压内核 px 标题/字号，与 noteDocPreview.css 同档）   // 261005：AI 助手弹窗内局部布局（预设提示词行 + 复制动作行）   // 261005：Markdown 轻量子集渲染（从 bitable 提出，bitable 与 AI 面板共用）   // 261004：Markdown / AI 字段（单元格预览 + 展开浮窗 + 预览排版）
  "features/bitable/bitableFilterEditor.css",   // 260930：筛选条件树（远端 lake 风格 + 可复用）
  "features/bitable/bitableFillRules.css",   // 260930：条件填色配置与表格投影
  "features/board/boardEditor.css",
  "features/ink/inkPad.shared.css",
  "features/ink/inkPad.desktop.css",
  "features/ink/inkPreview.css",   // 261106：手写板只读预览（InkPreview）的槽位与减法规则
  "styles/dialog.css", "styles/document-status.css",   "styles/components.css",   "styles/tokens.css",   "styles/brand-launch.css",   // 261020：14A Paper Finch 启动动画（桌面）
  "styles/vendor-focus.css",   // 261023：第三方编辑器 UI 的焦点视觉归属（unlayered 覆盖层；规则见文件头）
  "styles/window-chrome.css",   // 261023：全屏（独立 Space）时撤掉「为红绿灯让位」的内距（顶栏 / 附件预览）
  "styles/feature.css",   // P3 起：功能域层（正文/等宽字体等）
  "styles/kit.css",       // P4 起：自有组件库（14 件）
  "styles/chrome.css",    // P5 起：应用外壳（活动栏/目录栏头部/状态栏 …）
  "styles/overlay.css",   // P5-c 起：浮层（对话框 / 菜单 / 气泡）
  "styles/kernel-theme.css",   // 260926：内核 lakex 主题变量集中映射（**未分层**，故意不进 @layer）
  // 基础层（260916 第二档 S3：原 styles.css 拆成入口 + 10 个域文件；入口只剩 @import 编排，不再计声明）
  "styles/app/base.css", "styles/app/dialogs.css", "styles/app/editor.css",
  "styles/app/misc.css", "styles/app/panels.css", "styles/app/quick-notes.css", "styles/app/settings.css",
  "styles/app/shell.css", "styles/app/tabs.css", "styles/app/vendor-board.css",
];

/** 基线（按本文件的 scan() 实测）。只允许变小 —— 唯一例外是「按职责归并」（HANDOFF §2.48 的 S2/S3）：
 * 把规则从一个文件搬到另一个文件会合法地抬高接收方的计数：此时同步抬高该文件基线，
 * 并在同一批把来源文件的基线调小（搬走多少、留下多少要对得上，让总量保持可见）。 */
const BASELINE: Record<string, { decls: number; dupGroups: number }> = {
  // 261006（UI 刷新 Phase 1.2）：chrome.css 470→473、app/shell.css 424→427 ——
  //   chrome.css +3 = 同步提示条去掉「单侧 3px 色条」改用图标色（.sync-toast-icon--ok/--error/--unavailable）；
  //   shell.css +3 = 目录/大纲筛选行高度动画改 grid-template-rows（.dock-filter-row 的 display/grid-template-rows/min-width
  //   与 .dock-filter-row__inner 的 min-height）。两处都是合法新增（非覆盖回涨）。
  "components/app/noteTagRow.css": { decls: 17, dupGroups: 0 },   // 261107：补登记（此前漏在棘轮外）；261110 第二批：移除钮/添加钮迁 ln-iconbtn--compact / ln-chip--add ⇒ 38 → 17
  "components/app/sidebarPinned.css": { decls: 29, dupGroups: 0 },   // 261107：补登记
  "components/app/sidebarTagFilter.css": { decls: 31, dupGroups: 0 },   // 261107：补登记；261110 第二批：chips → .ln-chip（容器变量给 max-width）、清除钮 → ln-btn--link ⇒ 40 → 31
  "components/app/syncConflictsPanel.css": { decls: 87, dupGroups: 0 },   // 261107：补登记
  "features/editor/aiAssistantCard.css": { decls: 10, dupGroups: 0 },   // 261107：补登记
  "features/tags/tags.css": { decls: 195, dupGroups: 0 },   // 261107：补登记；261110 第二批：两条行主区 button 复位迁 .ln-row__main--row ⇒ 217 → 195
  // 261110 +1 = .diary-dir 的 min-width:0（flex 项默认 min-width:auto 会被内容顶住，拖拽无效）。
  "features/diary/diary.css": { decls: 144, dupGroups: 0 },   // 261109 实测：日记空间版面（左 280 年月栏 + 主区容器 + 空态），无重复组、无 !important
  // +12（261109 七改）：左栏可拖分栏（容器/分隔条/拖拽态 3）+ 按日期确认行（4）+ 日记本图标位（2）+ 同一天多篇时刻列（3）；
  // 分隔条视觉复用 kit 的 .ln-split-handle，只有布局归属，属新增交互形态非覆盖。
  // +13（261109 六改）：条目选中/hover 状态（之前被 background:transparent 盖掉，点了看不出选中）+ 同日多篇的时刻列 .diary-entry__time + 「按日期新建」浮层内距；
  // 全部用既有 --lake-* 令牌，属新增状态/形态非覆盖叠层。
  "components/app/noteDocPreview.css": { decls: 20, dupGroups: 0 },   // 261106 新文件：文档只读预览统一排版作用域（正文 14px/1.7 + 标题 em 缩放 + 列宽 760px）：容器/错误行/宿主铺满/字号行高/4 条标题/列宽，无重复组、无 !important
  "styles/index.css": { decls: 0, dupGroups: 0 },   // UI 重设计 P1：单入口（@layer 声明 + @import 编排，0 声明）
  "components/ui/nodeIcon.css": { decls: 98, dupGroups: 0 },   // 261210 +2 = .node-icon-picker 的 box-sizing:border-box + max-width:calc(100vw-8px)：窄窗/长目录下 418 宽面板不再冲出视口（用户报「被边界遮挡 / 底部文档调不起来」）。   // 261119 冗余收口：97 → 96（−1，按实测）= 删 .node-icon-picker__type-action（align-self: center 与 kit .ln-tabs__action 逐字重复；TSX 同时挂过两个类）⇒ 直接用 kit 类、删本地规则。 // 261119 找回丢失样式（回升，逐条写因）：78 → 97（+19）= 恢复底部分类页签 .node-icon-picker__tab 一族 —— 基座（+14：flex 1 1 0 等分 / 27px 行高档位 --lake-ctl-h（替代旧硬编码 26px）/ 格内距 / 三态几何）+ :hover 底（+1）+ .is-active 加粗与字色（+2）+ :focus-visible 焦点环（+2，与面板其他可点件同档、原规则漏配）。来龙去脉：261020 定稿等分小页签 → 261107 收口把 TSX 类名改 __type-tab 而规则留在原名（99829213）⇒ 规则孤儿 → 261110 误判「死类」删除 ⇒ 样式丢失、挤成一团（用户 261119 报障）；本次恢复的是被误删的既有视觉，不是新形态。此前 261020：117 → 95（−22）= 删掉旧 40 线性图标 + 8 档色板（−27），再加回容器的「表情符号｜图标」两页页签（+2）与面板自有空态（+1）；只剩表情页与语雀插画网格
  "components/ui/colorPalette.css": { decls: 77, dupGroups: 0 },   // 261008：统一选色盘（15 条 .bt-color-* + .bt-popover + @keyframes，从多维表 CSS 原样移出）
  "styles/brand-launch.css": { decls: 14, dupGroups: 2 },   // 261020 新文件：启动标记容器/动画/静态兜底；2 个重复组 = prefers-reduced-motion 对 anim/poster 的 display 切换（移动端同一无障碍登记模式）
  "styles/feature.css": { decls: 345, dupGroups: 0 },   // 261125 审计 M-02（来源侧下调）：348 → 345（−3）= .ln-label__text 设置文字档收编进 compat.css。   // 261125 审计 T-03（只降）：349 → 348（−1）= 等宽映射单源收进 fonts/font-overrides.css，删本文件重复的 font-family 声明。   // 261119：+2 = 书签卡封面「两级皆败」静默隐藏（.lake-bookmark-cover-failed 的 display:none + 兄弟 .ne-card-bookmark-body 摘封面间距；bookmarkCoverFallbackGuard 运行期加/摘类，合法新增非覆盖回涨）。   // 261117：+27 = 媒体缩放把手重构（把手盒贴媒体视觉盒 + 边缘长条/角点分型 + 三档拖动光标 + 内核 .ne-ui-image-resizer* 接管隐藏）；此前 +36 = Lakex 视频完成态自适应（正文宽度百分比 + 对齐 + 边缘拖拽手柄） ratio 自适应（内容/播放器/卡片容器纵向 shrink-to-fit；16:9 满宽、竖屏居中，去掉固定 450px 白边）。   // 261116 用户定稿：−5 = 删 .settings-ctl-col（S3 行按钮改横排，跟随全站「操作横排」风格；控件列本身就是 flex row，无需专用类）。   // 261116 用户验收（整块行）：+10 = 「带操作组的整块行」网格化（:has 三组规则：display/grid-template-columns/column-gap/align-items + actions 的跨行/居中/右对齐 + 其余子项整宽）——统一 9 处，替掉各行零散排版；   // 261116 用户验收（S3 配置收进弹窗）：+22 = 设置页 S3 行右侧竖排按钮列 .settings-ctl-col（5）+ S3 配置弹窗（17：宽度/内层堆叠/字段行改上下/输入铺满/说明块边距/状态行/粘贴按钮靠左），全部自有类、不碰 .ln-* 原语。   // 261116 用户验收（图3 + 常规页）：+3 = 设置下拉窄栏宽（.settings-select 固定 200px、字段列改右对齐；用 feature 自有的 .settings-select 而非覆盖 kit 的 .ln-select*，见 primitives.test）。   // 261114：+21 = 文档内嵌画板卡（Drawnix）工具条固定为卡内左侧竖向轨（与移动端 edit-surface-kernel.css ⑤ 同一份口径；4 条选择器：容器 8 + stack 3 + tool-icon 1 + input 视觉隐藏 9）。修复「视口≤720px 时创建栏变卡顶横轨被裁」的几何 bug，作用域仅 `.lake-editor-tab ne-card[data-card-name]`，不是覆盖既有声明。   // 261112 Q1：删 3 条被 feature 层压死的 legacy 声明（.bitable-editor 的 background/overflow + .board-editor 的 overflow）；本条基线随实测下调（288 → 209，差额含此前批次的死声明清理）   // 261017：+15 = S3 第三方服务说明（浅底提醒块：容器 + 标题 + p/ul/li + 免责），对齐思源 S3 设置页；合法新增，桌面设置页作用域  |  261006：+141 = 设置·资源改成「未引用资源浏览器」（.asset-browser 双栏版面：筛选/列表/预览台/批量条/5 类预览舞台/两个弹窗宽度；行与空态复用 kit 的 .ln-row / .ln-empty）——全是新增版面、无覆盖既有声明，且桌面专属作用域 .settings-panel  // 260930 设置页重做：+30 = 分组内容由「灰底块」改「一叠白卡」（.config-section 表面/标题条 + 行统一 padding/border）+ 新增表单行 .config-item--field（标题在左、控件在右单行）+ 字段级错误 .config-item__error/.config-note（此前 .settings-hint 无定义）+ 名称行对齐徽章；全是新增盒子/间隔，不覆盖既有声明，且桌面专属作用域 .settings-panel（移动端不加载本层）。此前：视觉优化 + 内核编辑器主题桥（lakex 跟随深色/暖色：含 .ne-ui-toolbar）；260923 收敛：-19 = 大纲侧栏的 .outline-* 覆盖并回 features/outline/outline.css 单一来源；260926：+2 = 修内核图标选择器（.ne-icon-symbol→.ne-icon）+ 直接覆盖工具条文字/原生大纲底色（内核浅色 schema 以未分层 <style> 注入、压过变量桥）；合法新增非覆盖回涨
  // 261109 七改：+37 = 月历原语 .ln-calendar*（从 bitable 的 .bt-date-* 上收，多维表日期字段与日记「按日期新建」共用）。
  // 261115 A16：+8 = forced-colors（高对比度）兜底。写在原语文件是本仓红线（primitives.test.ts 禁止 feature/app 从外面覆盖 .ln-*）；:where() 包选择器避免与上方同名规则组成重复组。
  // 261115 A13 试点：+29 = .ln-select--native（base-select 触发器 + ::picker(select) + option 态）；
  // 261116 推广到桌面全部 13 个下拉调用点（经 AdaptiveSelect）；失败可整段删除。
  "styles/kit.css": { decls: 782, dupGroups: 0 }, // 261209 D3（新增原语变体，非覆盖回涨）：779 → 782（+3）= .ln-tip--tooltip 修饰类（指针穿透 + 入场动效）+ .ln-tooltip-layer 定位壳（指针穿透）；进场 keyframes 不计声明（扫描器跳过 @keyframes），视觉仍复用 .ln-tip 单一表面。   // 261125 用户裁决 7（审计 T-06，新增原语变体非覆盖回涨）：773 → 779（+6）= .ln-btn--primary.ln-btn--danger 实心危险组合两态（默认/hover 实心红 + 按下翻 danger-soft 三件翻转；与移动 mb-btn 同模型）。 // 261125 审计 S-04（按职责归并，合法抬高接收方）：766 → 773（+7）= .ln-empty* 全家族收进单一区块（display/justify-items/text-align + --idle padding + svg 三件），来源 components.css 同批 −7，总量不变。 // 261120：+12 = SplitHandle 的 y 轴（上下分栏）变体 —— .ln-split-handle--horizontal（cursor）+ ::before 命中区（上下各 4px、整宽）+ ::after 视觉短横（居中 48×2）。与 x 轴同一条原语，只换轴向。   // 261116 P1-1/P1-2：+17 = 新增 .ln-send-circle（32px 圆形发送/停止收单一来源，含 hover/active/disabled/--stop；两端逐字节重复各 −16）+ .ln-pill height→min-height 不增声明。   // 261116：+24 = 药丸开关收原语 .ln-pill（基座 10 + hover/focus + 开态 3 + disabled 2 + --icon 2 + aria-pressed/is-on 组…）——AI 助手与 AI 写作原先各写一份同几何拷贝，现只此一份。   // 261116：+1 = .ln-switch[aria-checked=true] .ln-switch__knob 的 background:var(--lake-text-on-accent)（开态滑块取纯白才能在 accent 轨道上读出来；关态轨道改走新令牌 --lake-switch-off-track，只换值不加声明）。   // 261116：+1 = .ln-select--native 的 align-items:center（base-select 内部内容贴顶 ⇒ 值/箭头比盒子中心高 4–5px；与自研 .ln-select 同几何）。   // 261110 按钮审计第二批：+63 = 新原语三件 + 一个变体（.ln-chip 五态 + --add/--danger/--static/--compact；.ln-check 小记多选勾选框；.ln-iconbtn--danger 危险图标钮；.ln-row__main--row 单行横排变体）。属「同一交互语义收为单一来源」的净新增：对应 feature 侧 quick-notes/tags/noteTagRow/sidebarTagFilter/nodeIcon/kernel-theme 全部下调（合计 −244），总量下降。   // 261110 按钮审计：+15 = .ln-row__main（行内可点主区：撑满/透明/左对齐/焦点环，收编历史行与小记行各写一份的 button 复位）。   // 261110 按钮梯队定稿：+17 = L2 outlined（边/字/两态）、L4b link（字/两态）、L5 danger+ghost/danger-text 合并、selected 覆盖三层、compact 尺寸；基座补 hover。旧 --settings 删除（43 处迁到 --outlined）。 // 261110：分段控件整体加厚（声明数不变，只改值）。 // 261109：+4 = .ln-btn--outline（设置页动作按钮统一「主题色描边 + 透明底」：色/边/两个状态背景；用户定稿不再填色，属新增原语变体非覆盖）。   // 261106：+1 = .ln-tabs__action 加 align-self:center（页签行右侧动作垂直居中；用户验收）。   // 261105：锁实际计数；直属SVG +2、删除disabled hover -1。   // 261017 B 批（滚动边缘渐隐）: +5 = .ln-scroll-fade（mask-image + 两个 --ln-fade-* 默认值）+ data-fade-top/bottom 两条 28px；采样色在 themes/base.css，不进本文件  |  261017 A 批（动效物理）: +8 = .ln-btn 按压 transform、.ln-iconbtn:active transform、.ln-row__actions/.ln-tabs__item/.ln-select/.ln-form__row/.ln-row2/.ln-tag--hoverable 各补 1 条 transition；同批 .ln-btn/.ln-iconbtn 的 transition 只是加了一项、不增声明  |  261017 Q3: +4 = 选中态语义令牌迁移（.ln-row/.ln-menu__item/.ln-btn--secondary.is-selected:hover + .ln-iconbtn(.is-selected/:hover) 两处 hover 档）  |  261017: +7 = .ln-tip--wide（长内容 hover 预览宽版；同 .ln-tip 表面，只加宽/限高/内滚）  |  261006 Phase 2.2: -40 = 删除零调用的死原语 .ln-card*（设置页走 .config-*、多维表走 .bt-*）与 .ln-toast*（同步/撤销/底部提示各有既有实现），并把分段控件轨道改下沉底、页签静息态退到 text-3  //  261006 Phase 2.2: +2 = .native-title-tip 表面（全局 title 拦截器，见 components/ui/NativeTitleTips.tsx）  //  261006 Phase 2.2: +48 = 新增 checkbox/radio 自绘原语（桌面 .app-shell 作用域，排除内核正文待办框）；勾选用边框旋转绘制，不引入颜色字面量  //  261006 Phase 2.2: +4 = 原为 +4；随后修「块状药丸/文字右移」再 +10（列表改 flex 列、选项 100% 宽、勾选位改右侧绝对定位、展开/聚焦统一为柔光环） 新增下拉弹层样式 .ln-select__list (min-width/max-height/overflow) + .ln-select__item (white-space)，取代原生 select 的系统弹层；选项复用 .ln-menu__item  // 260930 大统一：+14 = 单行省略工具类 .ln-ellipsis(--grow) + 图标按钮主色变体 .ln-iconbtn--accent + 菜单项选中态；并把 overlay.css 的 legacy 菜单项选择器（.top-menu > button 等 5 个）**收编进本文件的 .ln-menu__item 单一规则**（那边对应减少，见基线注释）     // 260929：横向页签原语按用户选定的「墨线 + 计数徽标」重建（基座取自 components.css 的 legacy 墨线 + 补回 min-width/cursor，新增 .ln-tabs__count；随后回收站/历史/表单全部迁入、删掉过渡的 .ln-tabs--seg 变体 ⇒ 558 → 593 → 577）。原记录 —— P4 组件库 + P5-g 面板件 + P5-h 控件 + P5-i 开关（实测）；260926：+8 = 补回 .b3-switch::after 被删源漏掉的滑块基线   // 261112 Q1：删被上层压掉的 legacy 死声明后实测下降（审计 03 P1-1；明细见 scripts/ui-metrics.mjs 的 shadowedDecls）
  "styles/chrome.css": { decls: 579, dupGroups: 0 },   // 261120「已收起」分区可上下拖拽（用户追加）：+6 = .sidebar-collapsed.is-manual（固定高度 + 取消 1/3 上限）+ .sidebar-collapsed__splitter（纵向分隔条几何：sticky? no position/flex/height/margin）。   // 261120「已收起」笔记本分区（用户点单）：+33 = .sidebar-collapsed 分区（flex 列 + 1/3 目录栏高上限 + 上分割线）+ 标题行（27 高/8 圆角/悬停 press 底/计数）+ 展开体（区内滚动）。   // 261120 目录字号试档（用户点单第二轮）：+1 = .note-row-copy strong 的 line-height: var(--lake-line-height-tight)（字号改 14.5px 后行盒会撑到 29px、破行高 27/29 与 contain-intrinsic 23/25 ⇒ 用 tight 把行盒压在 21.6px；字号那条是改值不加声明）。   // 261120 目录行三件套圆润 chip（用户点单，参照思源图1/图2）：+6 = .tree-chevron 18×18+8 圆角常驻 chip（disabled 拆出 background/ cursor 2 条）+ .tree-row-action 22×22 同圆角 press 底（border-radius/background 2 条）+ 动作钮自身 hover 升字色（color/background 2 条，kit 的 .ln-iconbtn:hover 会把 chip 底冲回 hover 浅底，必须定格）+ .tree-row-actions 两块 chip 之间 gap 2px。   // 261119 行间隙微调（用户点单）：+1 = .note-row 的 margin-bottom:1px —— 目录行块间 1px 空隙，hover/选中圆角块与相邻行分离（思源式独立行块）；行高 27/29 档位与行内内距不动，实测笔记本行前的缝仍 1px（外边距合并）。   // 261112 task-105：+1 = .document-notice-toast button 的 pointer-events:auto（提示条容器改为穿透点击，只有动作按钮重新接收事件）。   // 261111：+1 = .tree-row.type-notebook 的 contain-intrinsic-size: auto 25px（笔记本行真实 29，占位要按它算，否则滚入视口跳 2px）   // 261111：+2 = .tree-row .tree-row-action 固定 22×22（目录行内动作钮受 27px 行高约束，不跟随 compact 26；否则 hover 显形把行撑到 30px ⇒ 鼠标划过整列跳动）；属行内 affordance 例外，非覆盖 // 261110 试调：+1 = .toolbar__workspace 抬到 14px（空间切换触发器；仅试，回退时同步回 527） // 261109：+11 = 日记空间 shell（.diary-space-active：藏目录栏/状态栏 + 工作区铺满 + .diary-space 占满栅格；照抄 tags/trash 同款，不是覆盖回涨）   // 261106 task-81：+5 = 目录树多选选中态（淡底/内描边/hover/图标色，3 条声明 + 2 条 hover/图标各 1）；   // 261105 P1 三修 // 261105 P1 三修：+11 = 标签空间隐藏目录栏（.tags-space-active 与 trash/resources 同口径：sidebar/statusbar 隐藏 + workspace 透明铺满 + .tags-space 占满栅格；照抄既有规则、非新增覆盖层）。   // 261105：浮动目录几何归shell，compat旧规则删7条。   // 261105：+5 小记分段控件尺寸归shell，保留原内容占位。   // 261009：+3 = usheet 状态栏上移到 Univer 底栏正上方（[data-doc-kind="usheet"] 的 bottom/height/min-height）   // 261008：+10 = 分屏合并标签（两段标题 + 分隔线 + 分组图标；一个标签 = 分屏组）     // 261006：+1 = 回收站成页 pane 的 padding-top 归位（顶栏 fixed + workspace 上缝 ⇒ 基类又算了一遍顶栏）     // 260930 续：+3 = 目录行「已锁定」小锁 .tree-row-lock（非交互、行尾常驻）   // 260930 大统一：-39 = 目录栏图标钮（.dock-icon-btn 6 条规则）与目录行动作钮（.tree-row-action 3 条）的视觉声明收编到 kit 的 .ln-iconbtn(--compact/--accent),  // 260929 续：+2 = 多维表状态栏改为**贴着底栏上沿停靠**（[data-doc-kind="bitable"] 再补 height/min-height 22px，与 sheet 同口径）⇒ 底栏不被状态栏压住。260929：+1 = 多维表文档状态栏上移让位底部常驻汇总栏（[data-doc-kind="bitable"] 的 bottom，与 sheet 同层变体）。P5 外壳 + S1+A + 整边缩略图槽；260922：+21 = 左缘「跟手把手」（隐形热区里浮出、Y 跟手、点击固定；热区 39→8 与去缩略图同批）；+10 = 目录「悬浮」改半幅浮卡（固定高度、顶贴面包屑下缘、四角圆角）；260926 续：+1 = 本地空间指示 .workspace-local（未配置云同步时尾段显示本地图标）；+3 = 表格文档状态栏并入 sheet 底部统计行（[data-doc-kind="sheet"] 的 bottom/height/min-height——高度基线在本层，同层就地加变体，合法新增非覆盖回涨）
  "styles/kernel-theme.css": { decls: 78, dupGroups: 0 },   // 261210 +1 = .ne-table-highlight 隐藏：内核表格行列选区的覆盖层默认用 danger red，且悬停删除按钮后旧行会残留；行/列条已映射 accent，选区仍有表达（改值不加声明的是 --lakex-editor-table-bar-danger）。  // 261125 用户裁决 7（审计 T-06）：75 → 77（+2）= primary+danger 实心危险组合的两态文字色未分层补钉（默认白字压 danger 红字 / 按下翻红字；kernelButtonColorPins.test 同步）。 // 261109：+1 = button.ln-btn--outline 文字主题色补回（未分层压过内核 button 继承；danger 组合单独保持红色）。   // 261020：+14 = 内核/antd 未分层 `button{color:inherit}` 会吃掉 kit/legacy 的语义文字色；按未分层补回 ln-btn / b3-button / 小记标签按钮的 color，不动背景/边框/状态。 // 261014：−5 = 该浮层改**自有面板**（.ln-popover + components/ui/nodeIcon.css）⇒ 261013 为它钉的 5 个 --lakex-editor-* token 全部撤掉（那些声明会同时影响文档里内核自己的表情面板，用户要求互不影响）  // 261013：+5 = 「选图标」浮层复用内核表情面板 ⇒ 给该表面钉 5 个内核 token（--lakex-editor-background-foreground/-text-color/-text-caption/-background-primary-hover/-border-primary）。为什么必须有：这些 token 是内核**挂载编辑器时注入 schema `<style>`** 才有的，实测无编辑器时 tag 数 0、token 缺失 ⇒ 面板 `background-color` 失效、**整块变透明**；钉在未分层本文件 + 0-2-0 才压得过内核自己的 0-1-0 声明，且只作用于该浮层。  // 260930 续：+1 = `.lake-editor-mount.lake-ai-sel-hidden{--lakex-editor-selection:transparent}`（AI 面板打开时屏蔽原生选区色，自绘高亮零闪烁；必须放未分层本文件才压得过上面那条，见文件内注释）。此前：删除「有背景文字单独 ::selection」无效特判后扫描仍为 61；选区改由半透明 --lake-select-bg 承载。260928：+1 = ④「内核品牌绿」例外（固定工具栏加号单独钉回 --lake-kernel-brand-green；浅/深分别走 Lake 原生 schema）—— 刻意的不统一，合法新增非覆盖回涨；原记录 —— 260926：内核 lakex --lakex-editor-* 集中映射（未分层）；60 = ①dark+warm 共用 43 + ②dark 反相 9 + ③light accent 8
  // 261115 A18：+2 = .ln-dialog__body 的 text-wrap: pretty + .confirm-dialog .ln-dialog__title 的 text-wrap: balance（排版断行；无几何变化）。
  // 261115 A02：+2 = .ln-native-dialog--top（顶部对齐变体：inset + margin，替掉 .ln-scrim--top 的 12vh 对齐）。
  "styles/overlay.css": { decls: 306, dupGroups: 0 },   // 261208 D1/D2：304 → 306（+2）= .ln-overlay-surface.is-leaving 退场相位（animation 走 --lake-motion-quick + pointer-events:none）；@keyframes ln-surface-out 按扫描器口径不计数。同时 .ln-overlay-surface 入场时长换 quick 档（**改值不加声明**，对话框/面板仍 fast/panel 250ms）。   // 261110 spike 两批实测收紧（此前基线 305 含历史余量）：对话框内距升 20 档 / 操作区 border-top / 对话框只有一套 18-14 字阶（删掉 5 个管理型弹窗的分档覆盖 -2）。   // 261106 task-88：+3 = 多选操作条提示行容器（提示 + 右侧动作按钮同行，导出后「打开所在文件夹」）；   // 261106 task-90：+50 = 移动目标树弹窗（搜索行/树容器/7 级缩进/展开箭头/行选中/当前位置徽标/禁用原因/命中高亮/错误行），替换原扁平列表；   // 261106 task-85：+36 = Markdown 导入进度浮层与结果汇总（进度文案/提示、结果摘要/分节/列表/原因右对齐/warnings 折叠）；   // 261106 task-81：+54 = 目录树多选浮动操作条（固定定位/行/动作/尾部/提示）+「移动到…」「批量打标签」弹层列表与深度缩进/错误行，全是新增版面   // 261106：+28 = 搜索增强（范围页签对齐输入行内距 / 最近搜索头与清空钮 / 空态与无结果引导 / 结果行左对齐），全是新增版面、无覆盖回涨 // 261105：管理标题/正文角色、长确认标题与按钮自动换行；单一来源，无新增重复组。   // 261017 A 批（动效物理）: +3 = .ln-scrim 淡入、.ln-dialog 入场、.ln-overlay-surface 入场（菜单/气泡原语级，custom surfaceClassName 共用）；三个 @keyframes 按扫描器口径不计数  |  260930 设置页收口：+2 = 面板型标题栏 .settings-panel-large .settings-header（常规 40px + 对称内边距，标题/关闭钮居中）——从 components.css 按职责并到 .floating-dialog-header 旁边（那边 -2），同一处来源、非覆盖叠层。此前：260930 大统一：-29 = 菜单项规格（.top-menu > button / .context-menu > button / .context-menu-item / .context-menu-submenu > button / .create-menu > button）**整段收编进 kit.css 的 .ln-menu__item 单一规则**（那边 +14）  // P5-c 浮层 + P5-j 搜索 + P7-b .top-menu 定位 + 菜单项布局三件套；260926 Phase 1a：+47 = 浮层原语统一；+3 = 多维表收编 .ln-overlay-surface--raised（对话框内嵌套下拉抬层）+ .ln-scrim--right（记录详情侧边抽屉），合法新增非覆盖回涨——.ln-scrim 基座、.ln-dialog 布局/表面单一来源（并自 dialog.css 收编）、.ln-dialog__actions、.ln-menu/.ln-popover 表面（自 kit.css 收编）；合法新增/归并，非覆盖回涨
  "styles/compat.css": { decls: 171, dupGroups: 0 },   // 261125 审计 M-02（按职责归并，合法抬高接收方）：161 → 171（+10）= 「ln-* 上下文变体」块收编 6 条域上下文几何（history 紧缝/回收站可点+文本保底/小记 meta 与整宽/设置标签文字档），来源 panels.css −3、quick-notes.css −4、feature.css −3，总量不变。   // 261125 审计 S-06（按职责归并，合法抬高接收方）：157 → 161（+4）= .ln-list-item__text 原语内收进省略五件套（min-width/overflow/text-overflow/white-space；flex 原有），来源 quick-notes.css 的 scoped 规则同批删除（那边 −5，净 −1）。   // 261116：151 → 157（+6）= 顶栏「左侧按钮区 | 多标签区」分隔线 .tabbar-divider（宽 0 + 0.5px 左边、14px 高、两侧 xs 间距、只随标签出现）。  // 261116 用户验收：+9 = 设置整块行的动作/统计改「说明在左、操作与统计在右」（.config-block > .config-block__actions 的 justify-content/margin-top + 新增 .config-stats 的 flex/gap/边距/次级色/小字号）——此前 .config-stats 完全没有样式，几个 span 靠空白字符挤在一起。   // 261017 侧栏溢出修复：-1 = .sidebar.sidebar-docked 的 margin 收单到 app/shell.css（那边底边距同时改为 0，避免 legacy 后加载的副本压回 4px）；此前：260928：+10 = 内核卡片错误兜底块 .ne-card-error-fallback（把 lakeRuntime 里违反 #14 的内联样式收成类，双端共用）；260923：-4 = .tab-item 盒收编到 app/tabs.css；260926：+4 = 补上 .config-block__actions 布局（该 JSX 类此前无任何定义）；+3 = 复位 <button>.b3-list-item 浏览器默认边框/底色/居中（历史快照行等，合法新增非覆盖回涨）
  "styles/a11y.css": { decls: 15, dupGroups: 0 },   // P7-e：无障碍最高层（reduced-motion 契约；靠层序而非 !important 取胜）。261111 task-16：+6 = 通用视觉隐藏工具类 .a11y-visually-hidden（position/width/height/margin/overflow/clip），供「骨架等加载占位仍需可访问名」复用；此前只有 SyncStatusPopover 的私有类，组件里不再各写 clip。
  "features/attachment/attachment-preview.css": { decls: 83, dupGroups: 0 },   // 261123 win32 融合标题栏：82 → 83（+1）= .is-win 工具栏右侧 138px 让位（原生窗口控制按钮浮右上，否则压住「关闭」点不到；与 .platform-win .tab-bar 同值）   // 260928：+4 = 预览表面与图片 Lightbox 同源（backdrop-filter blur ×2）+ 工具栏浅色化的 border-bottom + macOS 红绿灯让位 .is-mac（合法新增，非覆盖回涨）
  "features/editor/image-lightbox.css": { decls: 80, dupGroups: 0 }, // 261124 长按动作菜单（菜单/遮罩/菜单项 4 组规则）
  // 261008：文档分屏（.tab-panels.is-split 两列 + data-pane 分列 + 分隔条定位 + 分屏标签下划线）——全新文件，合法新增
  // 261014：34 → **9** = 浮动工具条（.tab-split-controls 药丸 + .tab-split-grip 把手 + .is-dragging + 两枚实心圆钮）**整体删除**
  //   （用户："去掉浮动条吧，彻底清除了"）⇒ 基线**调小**（只许降）；分屏动作改走合并标签右键菜单，未新增任何样式
  "features/editor/splitView.css": { decls: 10, dupGroups: 0 },   // 261022：+1 = 分屏两栏之间常驻 1px 发丝线（border-left，用户点单：两篇文档不再融合）
  "features/outline/outline.css": { decls: 255, dupGroups: 0 },   // 261125 审计 M-03（只降）：256 → 255（−1）= 删 .outline-sidebar__resize-handle::after 的背景色装饰性过渡（DESIGN Motion 规则 6；R-02 同口径）。   // 261125 审计 S-07（按职责归并，来源侧下调）：257 → 256（−1）= 宽窗栅格列定义收拢进 app/shell.css 壳层几何块（那边 +2）。   // 261125 用户裁决 4（审计 R-01，只降）：258 → 257（−1）= 删 .outline-item--selected 的左侧 3px 主色条（DESIGN Shapes 禁止单侧粗色条）；选中改 UI 选中三件套、内容盒过渡去 box-shadow/border-radius 装饰项（改值不加声明）。 // 261125 审计 R-02（只降）：259 → 258（−1）= 删 .outline-item 颜色/边框装饰性过渡（DESIGN Motion 规则 6，状态切换瞬时）；419 的过渡列表去 box-shadow 项、时长换 --lake-motion-fast（改值不加声明）。
  "features/editor/selectionToolbar/selectionToolbar.css": { decls: 158, dupGroups: 0 },   // 261119 第三轮改判（用户：「视频的工具栏弹窗做的不好，都有现成的图片宽高的样板了，照着做就行了」）：164 → 158（−6，按 scan 口径实测收紧）——视频「宽度」弹窗改为图片 imgsize 面板的**宽度单列变体**（共用样板组件 MediaSizePop + __cardpop/__inputrow/.ln-segment 共享规则，零新增），删 __videorow（1：内距随 CardMenu 形态一起退场，输入行走图片弹窗同型共享规则）/ __video-note（5：可见脚注删掉，语义提示改挂输入框 title → 全局 .ln-tip）。render 护栏 videoSizeMenu.render.test.tsx 改钉「与 imgsize 面板几何对拍（同一表面类/同一输入类/同一预设条类）+ 功能断言（Enter 提交/预设应用收起/Esc/范围钳制）」。此前 261119 用户终裁（改判）：「视频宽度弹窗还是使用内核风格吧，就和图片的风格保持一致就行了」⇒ 169 → 164（−5，按 scan 口径实测收紧）：删 __videopop（2：按内容取宽由 .selection-toolbar__kmenu 承担、tabular-nums 由内核 antd base 的 body 规则自带）/ __videolabel（2：「宽度/%」标签并入内核 .ne-card-toolbar-input-title）/ __videowidth（1：输入盒宽并入图片弹窗同型 .selection-toolbar__inputrow 共享规则）；__videorow / __video-note 只留业务排版（内距对齐内核菜单项 30px/20px 内容列）。口径 = 卡工具条内核家族表面，例外于 ln-* 单一来源：表面/菜单行/对勾/选中态全复用 CardMenu / CardMenuItem（cardMenu.tsx 家族单一来源），render 护栏 videoSizeMenu.render.test.tsx 钉「与 renderImage 菜单 DOM 类栈对拍 + 本文件零家族几何覆盖」。此前 261119 上一轮（.ln-menu 形态，已被终裁覆盖）：162 → 169。更早：基线 230 → 169 = 实测收紧（scan 口径）：261107 AI 面板布局归并出本文件后基线一直未校准，该批顺手按实测锁回。   // 261004 续：+7 = AI 弹窗右下角**垂直**拖拽把手 `.ai-dialog__grip`（只改高度）及其 hover；按钮行右侧留出把手位。此前 223：261004：AI 弹窗改为「外壳 max-height + 面板内滚动」——新增 .ai-dialog 纵向 flex + overflow、body 的 flex/min-height/overflow、bar 与 actions 的 flex:none（共 +8），并删掉 .ai-dialog__thread 的 max-height/overflow（-2）⇒ 净 +6。此前 217：260930「格式」父入口（+8）= 当前格式图标 + 颜色同款内核箭头的自写几何（含 width:auto —— 内核把按钮定死 26px，不放开箭头会被挤成 0 宽）+ 菜单项的图标/常规字号标签（内核 .ne-ui-item-content 是 16px/700，不适用）；再 +10 = 「标题1–6」二级菜单（贴行右侧展开 / is-flip 翻左侧 / 箭头格）。此前：+4 = 动作行换行（无遮罩浮层）；+16 = AI 助手对齐云端视觉（面板内边距/分隔/消息气泡/生成提示）；+43 = AI 助手对话框，表面/按钮复用 ln-dialog/ln-btn   // +1 = Lake 颜色面板的 native color input 覆盖整行透明命中层；+2 = __kmenu / __cardpop 各加 width:max-content
  // 260924 续：图片形态改内核卡片工具栏结构 + 云端顺序 ⇒ 删自有 menu/item/row/input/apply（-53），+4 外壳只定位；再 +45 = 图片弹窗（宽高/链接/边距）的 __cardpop 白卡 + 输入/复选/开关行 + 百分比段（均 --lake-* 令牌）；
  // 另：+18 = 浮栏 hover 说明（名称+快捷键）portal DOM 浮层；同批 -6 = 删「转为」下拉/heading 字形覆盖
  // 260924：+2 = 段落样式/字号去掉三角后，内核 .ne-ui-toolbar-select-value 固定 width:40px 需按内容收缩 + 收窄工具栏按钮内距（合法新增覆盖内核 legacy 层，非多层叠加）   // 260923 收敛：大纲样式从 feature.css/shell.css 并回本文件单一来源；再 -12 = 层级徽标改「两级语义+中性」，删掉 6 色相里 H3–H6 的 4 条规则   // 260923 W1-L2：-3   // 整边触发 + 去固定轨（合并重复材质规则）；260923 收敛：+2 + 删死 ::before —— 增强大纲样式从 feature.css 并回本文件单一来源（见下）
  "features/usheet/usheetEditor.css": { decls: 38, dupGroups: 0 },   // 261022：+1 = 隐藏 Univer 自带的 WorkbenchSkeleton 灰遮罩（Ready 前盖在内容上，用户报「灰遮罩感觉慢」）   // 261010：+2 = 底部计算条压到 32px（section 高度 1 条 + slide-tab-bar 的 padding-block 1 条）  // 261009：Univer 表格分包自有容器几何（9）+ 工具栏收起/展开（藏 ribbon-header-menu 1 条 + 右侧切换按钮 24 条，含独立槽位分隔线与 hover/active）——自有几何，不依赖任何表格内核样式
  // 260920：多维表编辑器（自研，v1）；+63 = 文本「扩大」浮窗；+37 = 行手柄/右键菜单/数据表列表；+82 = 网格线/列选择/列宽拖拽/日期选择器/范围选择/全收起切换（合法新增）
  // 260929：-30 = 分组样式按职责移出（→ bitableViews.css）+ 表底「添加记录」旧样式删除（改用共用 .bt-add-round）+ 删掉已冗余的 .bt-panel-add 组合规则；实测 1051（重复组 0）
  "features/bitable/bitableViewport.css": { decls: 7, dupGroups: 0 }, // 占位行/模型列宽单一来源
  "features/bitable/bitableEditor.css": { decls: 920, dupGroups: 0 }, // 261125 用户裁决 5（审计 R-04）：+2 = --bt-panel-border-w / --bt-panel-border 面板件 1px 边框原语（:root 单一来源；47 处边框收编为改值不加声明，内容区表格线不参与）；基线按实测收紧（收编前实测 918，旧基线 1034 含历史余量）。 // 261014：只读标量共享输入几何，新增flex垂直对齐2声明，无重复覆盖   //  261006 Phase 2.2: +5 = .bt-input 并入字段原语口径（控件静息边 + 圆角令牌 + hover/focus），高度保持 30  // 260930：统一实色卡（70 色 + 最近使用 + 自定义）新增 52 条声明。此前：-63 = 图标钮与菜单项收编 kit；+6 = 列宽/行高；+1 placeholder；+1 select text-align；+8 数据表行操作浮动
  // 260928 V01 多视图工作台：视图相关新规则一律进本文件（bitableEditor.css 已顶到基线，只允许变小）
  // 260928 V02：净 +4 = 看板配置面板的说明文案 .bt-panel-note（合法新增，非覆盖回涨）
  // 260928 T01：+4 = 表格底部列统计行贴底常驻（合法新增，非覆盖回涨）
  // 260928 T03：+2 = 多级分组层级缩进（变体选择器，合法新增）
  // 260929：分组样式按职责归并到本文件（复刻云端分组头 / 统计格 / 加进本组 / 组间间隔 / 折叠钮 hover）
  // 260929 续：+1 = 「添加」统一为共用圆形 + 钮 .bt-add-round（分组加进本组 / 表底添加记录 / 表头新增字段）
  // 260929 续 2：+8 = 分组头「分组值优先占位（flex）+ 首列统计固定长度 .bt-group-head-stat」
  // 260929 续 3：+5 = 分组头内容改**不进流**（.bt-group-inner 绝对定位），修 table-layout:auto 被长文本撑开列宽的错位 ⇒ 20 → 88
  // 260929 续 4：+17 = 分组汇总行固定 36px、未配置列的「统计」占位钮、底部汇总栏常驻并做薄（24px）
  // 260929 续 5：+5 = 表格撑满一屏（.bt-grid min-height + .bt-grid-filler 占位行），底部汇总栏才贴视图底
  // 260929 续 6：+5 = 「加进本组」不占行（行高 0 + 圆钮绝对定位悬浮在分组边界上）
  // 260929 续 7：+13 = 统计格改白底 chip + 共用 StatCell 内容样式（右对齐/▾/未配置 hover 显形），并删掉旧的「统计」占位钮规则
  "features/bitable/bitableViews.css": { decls: 141, dupGroups: 0 },  // 260930 续：+3 = 多维表右上角「更多」入口 .bt-viewbar-trailing（margin-left:auto 顶右）。原：+2 = 表头「新增字段」的 + 贴着左侧最后一列（`.bt-grid th.bt-th-add { text-align:left; padding-left:8px }`——th 默认居中把它甩到空白区中央；合法新增非覆盖回涨）。260929 续：+5 = 分组底衬（表头下 20px 间隙 .bt-group-head-gap、加进本组通道、组间、末尾占位行统一走 --lake-bg-subtle）；此前：单级分组卡片 + + 行下线
  // 260928 T02A：布尔 / 链接 / 评分 / 进度 单元格 + 字段类型 2 列网格（全新文件，合法新增）
  // 260928 续：+15 = 评分空星改实心（颜色换 --lake-border-strong）+ 进度条可拖动（轨道 position/cursor/touch-action、圆形把手 .bt-progress-thumb、只读隐藏把手）；合法新增非覆盖回涨
  // 260929：净 -3 = 进度数值框整体删除（随之删掉 appearance: textfield 与 ::-webkit-{inner,outer}-spin-button 两条声明）⇒ 回落 84 → 81
  "features/bitable/bitableFieldCells.css": { decls: 88, dupGroups: 0 },   // T02B.2：+17 = 关联选择器行/页脚（.bt-relation-row / -row-title / -foot / -count）−15 = T02B.1 的 .bt-relation-chips/-chip（已改为复用 .bt-option-* 原语）⇒ 净 +2；此前：+1 = 链接格的展示文本 .bt-link-text
  // 260928 V02 看板视图：分栏 / 卡片 / 折叠 / 新建分组（全部合法新增；空栏目必须能当投放区）
  // 260928 追加需求：卡片上的图片字段改为缩略图（.bt-kanban-thumbs/.bt-kanban-thumb，+9 合法新增）
  "features/bitable/bitableKanbanView.css": { decls: 97, dupGroups: 0 },   // 260930：-9 = 卡片附件**复用**表格那套 AttachmentChipList（删自养的 `.bt-kanban-thumb` 五条 + `.bt-kanban-files` 四条——行容器改挂共用的 `.bt-card-files`）
  // 260928 V03 画册视图：卡片网格 / 封面（裁剪·适应）/ 常规·紧凑（全部合法新增）
  // 260928 追加需求：封面改成可点按钮（就地重置原生按钮样式 + button 选择器），净 +4
  "features/bitable/bitableGalleryView.css": { decls: 62, dupGroups: 0 },
  // 260928 追加需求：表单「编辑表单 / 预览表单」双模的壳、题目顺序与直填直提布局（全部合法新增）
  "features/bitable/bitableFormView.css": { decls: 27, dupGroups: 0 },   // 260929：表单双模页签改 kit 原语后 -3（原 .seg 容器改由原语给几何，只留居中一条）
  "features/bitable/bitableRelationPicker.css": { decls: 145, dupGroups: 0 },   // 260930：+7 = 筛选编辑器在关联选择器里的内联布局（根编辑器/视图基线行）；此前 138：+30 = 关联选择器视图基线（只读筛选/排序行 + 视图分组表头/标签/计数）；此前 108：-7 = 选择器整表**复用**表格那套附件渲染（`AttachmentChipList`）
  // 260930：附件「文档类型」图标（用户：附件不展示名称/预览，直接展示类型）——11 个类型色 + 单元格小图标命中区 + 展开面板大图标 + hover 名称气泡（表面走 kit 的 .ln-tip，定位走 usePopoverPosition）；260930 后续：-14 = 撤掉「图标 + 文件名」形态（用户「看板视图不展示名称了」），+4 = `.bt-card-files`（看板/画册卡片共用的附件行容器，单一来源）
  "features/bitable/bitableFileIcon.css": { decls: 34, dupGroups: 0 },   // 261020：+9 = 大尺寸附件的「类型色纸页 + 扩展名」徽章（页身 currentColor / 折角 / 文字三个面各 1–3 条；颜色全部走 --lake-file-* 与 --lake-text-on-accent，文件内仍无颜色字面量）
  "features/bitable/bitableAiField.css": { decls: 32, dupGroups: 0 },   // 261004-b：-11 = 说明文字/包裹层归位到既有 .bt-field-label-text 与直排结构（删 prompt-wrap / warn / dialog-note / dialog-summary），字号/间距/圆角全量化令牌；@keyframes 不计数
  "features/bitable/bitableMarkdown.css": { decls: 17, dupGroups: 0 },   // 261005：Markdown 预览排版移到共用 components/ui/markdown/markdown.css（60 → 17，只余本域单元格/展开面板样式）,   // 261004 续：+1 = .bt-md-cell 右缘留出展开按钮空隙（与文本格 26px 同义，两格不再一个压字一个不压）；此前 261004-b 建 59 = 删繁写头/自写小按钮/分段几何（改用 .ln-segment + .bt-secondary），只留单元格布局 + 预览排版；字号/间距全量化令牌
  "features/bitable/bitableExpandPreview.css": { decls: 1, dupGroups: 0 },
  "features/editor/noteRefCard.css": { decls: 28, dupGroups: 0 },   // 261008 新建：文档引用卡（布局复用 kit，只补本卡排版）
  "features/editor/dataTableCard.css": { decls: 1003, dupGroups: 0 },   // 261210 记录面板/工具条收口：980 → 1003（+23）= ①右侧工具组（margin-left:auto + 2px gap）4；②附件展开浮层换回本卡表面 19（壳/标题条/body/投放区/卡片/添加按钮两态）。全部是**新交互形态**（不是覆盖回涨）、0.5px 边、无装饰性过渡、无重复组；浮层只作用于「数据表卡」加了自己的附加类，多维表抽屉不受影响。此前记录面板对齐多维表 + 视图页签只列已有视图：899 → 980（+81）= ①记录面板头部导航/标题 26（上一条/下一条按钮 3 态 + 标题截断）；②字段行标签「类型图标 + 名称」6；③桌面「字段值外框」4（对齐多维表记录抽屉）；④「＋ 新增视图」按钮 3 态 13；⑤移动端视图「＋」与菜单表面 32（触控 44 + 菜单 fixed/菜单项/禁用态）。新增全部是**新交互形态**（不是覆盖回涨）、0.5px 边、无装饰性过渡、无重复组；菜单表面复用 Overlay .ln-menu，只有移动端不加载 kit/overlay 才在本文件补表面。此前 261209 记录面板（画册/看板编辑态）：760 → 899（+139）= 桌面右侧浮层 100（面板壳/头/关闭与焦点/记录标题=主字段/字段行-标签-控件容器/「+ 字段」入口与类型菜单/卡片可点三态）+ 移动端底部 Sheet 39（遮罩 + Sheet 几何 + 头/关闭/体 + 44 输入/附件增删/加字段）；全部 --lake-* / --mb-* 令牌、0.5px 边、无重复组、无 !important；面板是现有 cells 编辑控件的复用面，不是第二套单元格。   // 261209 P2 大卡虚拟化（基线 6cddaddc）：735 → 760（+25）= 滚动容器桌面 60vh（1）+ 固定行高基座（tablewrap 行高变量不计声明；tr/rownum/cell 高度 3）+ sticky 表头（3）+ 虚拟 spacer 占位（4，高度由 CSS 变量注入）+ 只读文本单行（cellvalue 4）+ celltext 固定行高/居中（净 +3）+ 输入与下拉 100% 行高（2）+ 附件单行横滚（净 +5）；全部 --lake-* 令牌、无重复组、无 !important、桌面/移动同一套结构。此前 261209 P1 移动端编辑态（基线 01b8b69b）：588 → 735（+147，含编辑态附件缩略图 44×44 的 2 条）= ①编辑态触控几何（视图页签 / 表头改名/类型菜单/删字段 / 单元格 44 高 / 行号列整格删除 / 附件移除并排 / 加行加字段按钮 / 编辑态可点媒体 = 75）；②本卡浮层移动端表面（字段菜单 fixed + 菜单项 44 + 分隔线 / 原生 dialog 宽度与背板 / 对话框头身脚 / 44 按钮与主按钮 / 选项输入与删除钮 / 添加选项 = 70）。为什么必须写在本文件：移动端**不加载**桌面 kit.css + overlay.css，共享卡的 ln-* 控件在移动端没有样式 ⇒ 只能在卡自己的样式里按移动端令牌补；规则全部挂在 body.lake-mobile + 本卡类名下，不覆盖原语、桌面选择器零改动、无重复组、无 !important、字号全走令牌。此前 261209 P1 视图筛选 + 排序：528 → 588（+60）= ①ViewBar 两个入口的版面补充 1 + 计数角标 12；②筛选/排序浮层内容（面板 4/标题行 5/标题 4/说明 4/主体 5/主体限高 1/空态 5/错误 3/操作行 5/添加钮 1/排序行 5/字段槽 3/方式槽 1/删除槽 1 = 47）——浮层表面/按钮/输入全部复用 Overlay + ln-*，0.5px 边、无装饰性过渡、无重复组；属新增交互形态非覆盖回涨。此前 261209 P1 续 +51 = 表头类型胶囊触发器（按钮复位 + hover + focus-visible 3 条）+ 字段菜单小节标题 + 改类型确认/选项管理两个 ln-dialog 的宽度、选项列表/行/输入/删除/添加/空态/错误提示（浮层表面/按钮/输入全部复用 Overlay + ln-*，只有本卡版面；0.5px 边、无装饰性过渡、无重复组）。261209 新建 431：内联数据表卡 P1（表格 / 看板 / 画册 + 附件单元格 + 卡内提示；全部 --lake-* 令牌、0.5px 边、无装饰性过渡；单一文件无重复组）。261209 +46 = 移动端只读窄屏适配**全部在 body.lake-mobile 作用域**（卡宽/内距收紧、字号统一 --lake-font-size-micro、ViewBar 横滚与触屏 hover 复位、表格外层横滚 + sticky 表头 + 50vh 窗口 + 40px 行高、看板 240px 横滚列 + 紧凑卡、画册 2 列 + 4:3 封面、只读媒体 cursor 复位）；桌面选择器零改动、无新增重复组。
  "features/editor/lockedTextCard.css": { decls: 122, dupGroups: 0 },   // 261127 视觉改版（用户点单「加密卡片线条太多太乱」，参照思源加密块；**外框保留**）：85 → 122（+37）= 卡壳回到 0.5px 边框 + 卡片底，删掉内部「双列横排密码框 + 带框动作按钮 + 两行提示」，换成「插画块 + 设置密码表单 + 解锁行 + 无框标题动作」四块新形态（mark/panel/form/lead/unlock/ghost 等）；同一时刻只渲染一种状态、无重复组（dupGroups 仍 0），属视觉形态替换而非多层覆盖。
  "features/editor/noteRefCardActions.css": { decls: 1, dupGroups: 0 },   // 261008 三改：动作条/编辑浮层的几何全部复用内核 .ne-card-toolbar / .ne-link-editor + kit 控件 ⇒ 只剩「链接」只读输入框的 cursor 提示（7 → 1）
  "features/bitable/bitableFilterEditor.css": { decls: 150, dupGroups: 0 },   // 260930：筛选规则/分组树/日期动态值/多选值/增删菜单 + 面板最大高度/滚动（全新文件）
  "features/bitable/bitableFillRules.css": { decls: 67, dupGroups: 0 },   // 260930：条件填色配置与表格投影（全新文件）；+4 = 「无背景色」填色块居中态（flex 三项 + 图标色），合法新增
  // 260928 V04 日历视图：月网格 / 日程 chip / 今天与跨月态（全部合法新增）
  "features/bitable/bitableCalendarView.css": { decls: 75, dupGroups: 0 },
  // 260920：独立画板文档（kind=board）容器（铺满 tab 格 + 去掉卡片态边框/圆角 + 内核分包加载占位）
  "features/board/boardEditor.css": { decls: 17, dupGroups: 0 },
  "features/ink/inkPad.shared.css": { decls: 259, dupGroups: 0 },   // 261104 十八批：+3 = 缩略图书签小点（position/top/left 之外还有尺寸与圆角，净 +3 宣告）；新增交互形态非覆盖
  "features/ink/inkPreview.css": { decls: 9, dupGroups: 0 },   // 261106 新文件：手写板只读预览槽位（flex/高度）+ 只读减法（工具条/纸张背景/只读角标/新建页 各 1 条 display:none），无重复组
  "features/ink/inkPad.desktop.css": { decls: 334, dupGroups: 0 }, // 261104 二十六批：138 → 305（+167）= 「页面」右侧悬浮面板（head/tabs/close/filters/chips/jump/summary/note 编辑区/search/list/row/grid/cell/角标/动作/新建/删除确认 ~40 条规则）+ 画布右侧留白（1 条）；同时整块删除旧「大纲」浮层（−约 20 条）。属**新增交互形态**（两个旧面板合并成一个），非覆盖叠层   // 261104 十八批：+68 = 大纲/书签面板（外壳 3 + 头部 9 + 当前页行 3 + 书签态 1 + 列表 5 + 行 15 + 页号 1 + 元信息 1 + 标签 1 + 空态 1 等）；新增交互形态非覆盖   // 261104 十七批：+25 = 单页导出（一个按钮 + 悬浮格式菜单），新增交互形态非覆盖   // 261102 T2-B：+4 = PDF 导入进度横幅（display/align-items/justify-content/gap；新增交互形态非覆盖）   // 260926：+1 = 内核「主题选择」岛抬到文档状态栏上方（bottom 按状态栏几何派生）；+2 = .board-editor--{restoring,hidden} 共用 content-visibility:hidden + pointer-events:none（display:none 会钳掉滚动位置、visibility:hidden 会被内核工具条的 visible 顶掉；均合法新增非覆盖回涨）；261006：+5 = 左侧创建栏三类工具项图标中轴对齐（隐藏 radio 移出流 3 条 + label 定位 1 条 + 注入触发器居中 1 条）
  "components/app/historySnapshotPreview.css": { decls: 77, dupGroups: 0 },
  // 261116 P4：+36 = 代码块行号（CSS 计数器）+ 复制按钮（悬停显现 / 触屏常显 / 焦点环）；dupGroups 仍 0。
  "components/ui/markdown/markdown.css": { decls: 93, dupGroups: 0 },   // 261005：Markdown 轻量子集渲染的共用排版（从 bitableMarkdown.css 提出 43 条）.md-preview，bitable 与 AI 面板共用
  // 261115 A12：+1 = .ai-dialog__composer .ai-dialog__field 加 field-sizing: content（AI 输入条自增高改 CSS，删掉 JS 量 scrollHeight 的实现）。
  "features/ai/aiDialogParts.css": { decls: 167, dupGroups: 0 },   // 261116 P1-2：183 → 167（−16）= .ai-dialog__send-circle / --stop 收进 kit .ln-send-circle（唯一来源；两端各删一份实现）。   // 261116 用户裁决（第三稿 chat-demo）：170 → 183（+13）= 输入卡改「紧凑卡 + 底部一行」：卡片本体/聚焦环/内部 textarea 自增高、药丸开关（三态）、圆形发送首版；全部新增样式形态、无覆盖既有声明。   // 261116：输入条恢复单行原样（删大卡片网格/聚焦环/图标/工具行/发送位共 5 条规则），基线随实测收紧。   // 261116 消息版本 / 分支：144 → 170（+26）= 版本切换行（◀ n/m ▶ + 计数）、用户提问行的悬停「编辑提问」与编辑态说明行；新增是对话面新语义，不是对 k   // 261116 消息版本 / 分支：144 → 170（+26）= 版本切换行（◀ n/m ▶ + 计数）、用户提问行的悬停「编辑提问」与编辑态说明行；新增是对话面新语义，不是对 kit 原语的覆盖。   // 261116 AI 面 DeepSeek 化（用户点单）：92 → 144（+52）= 消息列 760 居中 / 用户浅灰气泡 22 圆角 / 助手 24 头像 + 无气泡正文 / 输入大卡片（24 圆角 + 卡片阴影 + 底部动作行）；新增的是对话面新形态，不是对 kit 原语的覆盖（原语文件零改动）。   // 261110：+4 = 面板头 .ai-dialog__head（左上角「钉住」入口的 flex 行：display/align-items/gap/padding），用户点单新增，非覆盖
  // 261109 七改：+5 = 左栏可拖（.aiw 从 grid 改 flex 净 +2、.aiw-handle 2、.aiw.is-resizing 1）；分隔条视觉复用 kit。
  // 261110：+2 = .aiw 补回 grid-column（.workspace-view 是 display:contents ⇒ .aiw 是 app-shell 网格子项）+ .aiw-main flex 吃余宽。
  // 261110 +2 = .aiw-side 的 min-width:0 + overflow:hidden（同上：历史标题把左栏顶到 342px ⇒ "拖不小"）。
  // 261110 风格统一（用户定稿：先统一、不改结构/交互）：控件全部换成 kit 的 ln-* 原语 ⇒ 446 → 301。
  // 减少来自「同一视觉在业务文件里又写了一遍」：新对话/发送/停止/工具钮/文档行/历史行/提示词卡片（改菜单行）/
  // 表单行/标签 chip 的配色、边框、圆角、字号、悬停/选中态；只剩布局（宽度/内距/缩进/两行文本排布）。
  // 提示词库从 3 列卡片改菜单行列表（.ln-menu__item，宽度 360），少掉网格与卡片两套几何；
  // 另删掉零引用的 .aiw-handle（分隔条由 SplitPane + .ln-split-handle 提供）。
  // 261110 二/三/四改：净 331 —— 左栏字号 14px（自己的类，**不覆盖 ln-* 原语**）、搜索行外边距、置顶图钉、行标题 gap；
  // 分隔条定位类 .aiw-handle 恢复（position:relative + 零宽 flex，kit 命中带依赖它；误删过一次，别再删）；
  // 思考块默认折叠；两个弹窗升级浮动窗（正文一列布局 + 小记 textarea 吃满，尺寸/拖动/缩放来自 useFloatingDialog）。
  // 控件视觉仍全部走 ln-* 原语，未回退第二套。
  "features/aiWriting/aiWriting.css": { decls: 497, dupGroups: 0 },   // 261116 P1-2/P2-2：530 → 497（−33）= 删 22 条死 CSS（.aiw-pick__doclist/__doc/__switch/__search* 全仓 0 引用）+ 16 条 .aiw-send-circle 收进 kit（−16）− 5 条 chip 命中区伪元素（+5）。   // 261116：518 → 530（+12）= 附件缩略图可点开大图：chip 与历史气泡两个按钮语义包装（各 6 条复位声明，视觉仍是原缩略图）。   // 261116 task-22 第四稿：511 → 518（+7 = 附件 chip 的所属文档名 .aiw-attach-chip__doc 单行省略；句子级 UI 新增，dupGroups 仍 0）   // 261116 task-22 第四稿：470 → 511（+41 = 附件来源菜单 2 / 本机文件 chip 与体积 5 / 历史本机文件气泡 chip 2 / 全库搜索框 3 / 文件选择列表 2 / 余为面板间距；属模式判据 UI 与两类来源的净新增，无覆盖回涨，dupGroups 仍 0）   // 261116 task-21 图片附件 Phase 1：382 → 470（净 +88 = 删 .aiw-pill 四态（−4，药丸收进 kit 原语 .ln-pill，本文件只留排布）+ 附件入口三态/chips/历史缩略图/选图器网格（+92）；属新增能力的面，无覆盖回涨，dupGroups 仍 0）   // 261116 task-20 输入卡对齐 chat-demo（AI 助手 261116 定稿）：344 → 382（净 +38）＝卡片内距改档（1）＋输入改无边框/自增高 field-sizing/max160（7）＋底部一行布局（2）＋药丸三态 .aiw-pill（11）＋附件占位 .aiw-attach 两态（5）＋圆形发送 .aiw-send-circle 五态（13）；同批删掉旧 .aiw-tool / .aiw-composer__hint / .aiw-send--stop 三组（−6）。属「同一交互语义收成一份形状」的净新增，无覆盖回涨（dupGroups 仍 0）。   // 261116 AI 面 DeepSeek 化（用户点单）：339 → 344（+5）= 消息列收到 760 / 气泡 22 圆角与 78% 宽 / 输入大卡片 24 圆角与卡片阴影 / 操作条 hover-focus 才显形；只换对话面观感，未动外壳。   // 261112 task-91：-11 = 「生成文档」弹窗提为桌面共享（components/app/PublishDocDialog，AI 写作与日记「转为文档」共用）⇒ .aiw-publish__* 的 11 条声明迁到 styles/app/dialogs.css 的 .publish-doc*；小记弹窗样式留在本文件。   // 261111：+2 = 停止按钮改危险档后固定成正方形（height + justify-content；此前只有 width，图标在 26 宽按钮里被 5px gap 推得偏一点）   // 261111：+2 = 提示词库条目加厚与间隔（.aiw-prompts 容器 gap + .aiw-prompts__item 上下内距；只作用于该气泡，不动共用 .ln-menu__item）   // 261111：+1 = .aiw-suggest__chip 空态建议加厚（height: calc(--lake-ctl-h + 4px) = 31，用户点单「这里变厚一点」；只作用于该屏排版，不动原语两档）   // 261111：+24 = 文档选择气泡改两列（左列表 / 右文档列）：picker 自身 row+overflow + list 列 5 + side 列 9 + side-head 5 + side-title 4；用户点单「笔记本内文档在后边展开」；属新增布局非覆盖
  "features/aiWriting/aiAnswerViewer.css": { decls: 21, dupGroups: 0 },   // 261109 新建：AI 答案内核只读渲染（未分层压内核 px 标题/字号；与 noteDocPreview.css 同档）   // 261109 新建：AI 写作空间（整页两栏 / 历史行 / 输入卡 / 思考块 / 消息操作条 / 提示词库 / 文档选择 / 弹窗局部）——合法新增，无覆盖   // 261107 视觉收敛：AI 面板全部布局从 selectionToolbar.css 归并到本文件（单一来源；表面/输入/按钮复用原语）。   // 261021 P1：+9 = 「附加当前文档全文」行（doc 行 flex/wrap/gap/margin 5 条 + label 2 + hint 2；开关本身复用 .ln-switch，无覆盖）。P0：+2 = 预设扩到 7 条后窄窗换行。261013：新增独立 progress 行 5 声明 + reduced-motion 1 声明；非覆盖/重复回涨。
  // 261115 A17：+1 = .note-info-dialog 的 container-type: inline-size（折列判据从视口改为弹窗自身宽度）；@media 里同步删掉重复的 grid 折列。
  "styles/dialog.css": { decls: 232, dupGroups: 8 }, // 261105：+3 = .name-prompt-dialog__error；+8 = 打标签弹窗（说明行/错误行/标题行对齐，令牌色；宽度选择器与 rename 并列复用） // 261105：+3 = .name-prompt-dialog__error（弹窗内错误文本：margin/color/font-size，令牌；与重命名同族弹窗共用尺寸选择器，不另写一套） // 261105：管理属性布局就地修改，并删去重复的窄屏 flex-wrap，按当前扫描收紧。   // 261017：+34 = S3 配置迁移弹窗（尺寸 + 多行迁移码输入/提示/错误/动作行；表面与按钮全部复用 .ln-dialog / .ln-btn，无覆盖）  |  +7 = .note-info-history-viewer 容器（260916 W-10：历史内联预览改只读 viewer，替代裸 dangerouslySetInnerHTML；合法新增非覆盖回涨）
  "styles/document-status.css": { decls: 80, dupGroups: 0 },   // 260930：+17 = 状态栏锁标识改可点（button 形态 + hover/focus）+ 解锁浮层内容类   // 260923 W1-L2：-8 = 被 shell 层 chrome.css 同名选择器覆盖；260926：+1 = 画板状态栏右缘对齐画板自己的 20px 栅格（[data-doc-kind="board"] 的 right；合法新增非覆盖回涨）   // 261112 Q1：删被上层压掉的 legacy 死声明后实测下降（审计 03 P1-1；明细见 scripts/ui-metrics.mjs 的 shadowedDecls）
  "styles/components.css": { decls: 389, dupGroups: 0 }, // 261125 样式批（只降）：415 → 389（−26）= S-05 删 .seg 死实现整块（19 声明，全仓 TSX 零引用，4 条 !important 随之出表）+ S-04 .ln-empty 半定义收进 kit.css（−7）。 // 261205 用户定稿 B'（行列互换）：+24（391→415）= 同步弹层统计表 .sync-stats-grid（表头/表体/格 nowrap+ellipsis/首列 4.2em/流量列 23%/弱化色 8 条规则）+ dd 去 overflow-wrap 改 nowrap+ellipsis（同一行内改值+补 2 条，防「176 MB」折行——用户红线：不许换行）；属新增版面非覆盖叠层。  // 261112 UI 审计 17 P1：+33（358→391）= 同步 warning 列表化（.sync-status-warning-* 七条规则：摘要+≤5 行可点+静态行）；属新增交互形态非覆盖叠层。  // 261110 spike 两批实测收紧（此前 366 含历史余量）：设置内容区改窗口底 + 空态图标统一 28。   // 261105 Batch3-B：+5 = 安全模式横幅容器 .safe-mode-banner（fixed 贴顶 5 条；内层复用 .tab-gone-banner，无新视觉）。   // 261105：设置尺寸归hook，删除强制宽度与重复表面。   // 261028：+2 = 同步浮窗收敛后的「查看历史」行内动作（.sync-status-inline-action）；261021：+2 = 全局搜索结果分组标题（.search-panel-section）   // 260930：-2 = .settings-panel-large .settings-header（其 padding 早已被 overlay 层的 .floating-dialog-header 压死）按职责并到 overlay.css 单一来源。此前 260929：-45 = .ln-tabs* 页签整套收编到 kit 层单一来源（那边同时 +33）；260923 W1-L2：-15 = 被更高层同名选择器完全压制的规则   // 260916 S4：原 overlays.css 改名 + 并入 @keyframes lake-pop-in；260926 续：+4 = .sync-status-local-note
  "styles/tokens.css": { decls: 6, dupGroups: 0 },   // 260923 审计：按实测收紧（隔离/桥接规则拆走后基线一直是 83，围栏形同虚设）
  "styles/vendor-focus.css": { decls: 4, dupGroups: 0 },   // 261023：第三方焦点归属 —— 2 条规则（outline:none ×1 + 主色边/柔光环/outline ×3），单一来源，不再逐功能打补丁
  "styles/window-chrome.css": { decls: 6, dupGroups: 0 },   // 261123 win32 融合标题栏：3 → 6（+3）= 全屏（F11）撤掉原生窗口控制按钮让位（padding-left/right 10px + no-drag），mac 全屏规则不变   // 261023：全屏 chrome 收口 —— 顶栏（10px/no-drag）+ 附件预览工具栏（16px）各一条覆盖
  // 基础层域文件（260916 S3：原 styles.css 拆成入口 + 10 个域文件；数字 = 拆分当批实测，只允许变小）
  "styles/app/base.css": { decls: 26, dupGroups: 0 },   // 261125 审计 T-04（只降）：33 → 26（−7）= 删 --shell-* 恒等别名族 7 条定义（使用点已全部恒等替换为 --lake-*）。   // 260923：+3 垂直几何令牌；同批删掉全仓零引用的 6 条死令牌（--ease-in-out/--dur-press/--shell-toolbar/--shell-radius/--shell-card-shadow/--shell-micro-card）   // 260923：+3 = 垂直几何令牌 --breadcrumb-height / --editor-toolbar-height / --tab-item-height（合法新增，非覆盖回涨）
  "styles/app/dialogs.css": { decls: 112, dupGroups: 6 },   // 261112 task-91：+14 = 共享「保存为文档」弹窗的中性段 .publish-doc*（正文列/说明/表单行/标签列宽/知识库选择器/标题输入/错误行；原在 features/aiWriting/aiWriting.css 的 .aiw-publish__*，同批删除并下调该文件基线 350→339）；只搬不增。   // 261112 UI 审计 17 I-9：+4（94→98）= 保存冲突对话框补 2 条本处专属样式（.save-conflict-dialog 宽度 + __file 文件名行），其余三段式改为复用 overlay 的 .ln-dialog；属补齐既有浮层样式、非覆盖叠层。  // 260923 W1-L2：-9 = 被 overlay 层同名选择器完全压制   // +2 = 二级子菜单高度兜底（max-height + overflow-y，260916 修「导出选项被窗口底边裁掉」；与定位上移配套，合法新增非覆盖回涨）   // 261112 Q1：删被上层压掉的 legacy 死声明后实测下降（审计 03 P1-1；明细见 scripts/ui-metrics.mjs 的 shadowedDecls）
  "styles/app/editor.css": { decls: 120, dupGroups: 0 },   // 261125 审计 M-01（只降）：122 → 120（−2）= 删 .lake-editor-tab > .lake-editor-main 的 flex/min-height 死声明（被 outline.css 基础布局规则压死，同层后加载者胜）。   // 261111：+1 = 阅读态大纲（内核 fixed 浮层）底边上收到状态栏之上（--statusbar-reserve），修锁定态三态都盖住底部状态栏   // 261111：+3 = 文档版式引擎撑满可视区（四层盒子 height:100%/min-height:0 + 引擎 min-height:100%），修「空白文档也能滚动」   // 261008：+4 = 面包屑下沉进文档宿主 ⇒ .lake-editor-tab 改纵向两段（display/flex-direction）+ .lake-editor-tab > .lake-editor-main（flex/min-height）     // 261006：+1 = 工具栏收窄到 30px、内核 32px 下拉触发器压到 26px（否则裁切）     // 260923 W1-L2：-1 = 字体规则被 tokens/feature 层覆盖   // P7-c：并入 styles/editor.css（选择器无交集 ⇒ 层叠等价）；+5 = maxView 适配；+4 = 锁定/解锁延迟销毁的旧实例层 .is-outgoing；+3 = 阅读态大纲只调位置（top/right）与「pinned 展开时正文让位」（260916）；260922：+1 = 正文左内距 56px（内核默认 40 不够块手柄簇 54；顺手修掉 H1 手柄出窗口）——合法新增；261005：+2 = 非活动标签改 content-visibility 保留布局，修切标签时内核 fit-width 表格重排"；261005：-1 = 非活动标签隐藏规则与 grid-area 上移到 tabs.css 统一（content-visibility 保留布局，修表格重排）"   // 261111 task-16：+43 = 编辑器懒加载骨架（.editor-skeleton / --composer / __toolbar / __pill×3 / __spacer / __body / __line×4 宽度变体）：替换 Suspense 的一行文字占位，纯静态块、几何由 .tab-panels grid 与 .quick-note-editor flex 外壳决定（无写死大 px），全部 --lake-* 令牌、0.5px 边、无动画。
  "styles/app/misc.css": { decls: 92, dupGroups: 0 },   // 261125 审计 S-07（按职责归并，来源侧下调）：93 → 92（−1）= 窄窗栅格列定义收拢进 app/shell.css 壳层几何块（那边 +2 含宽窗一条），本块只留窄窗落位/材质。 // 261125 审计 S-01（只降）：98 → 93（−5）= 删被 shell 层 chrome.css 压死的死声明（.note-list padding、.note-row.active color、.note-row-copy strong color、.note-row.active background/box-shadow）；.tab-item:focus-visible 选择器同批移除（不减声明）。   // 261020：−4 = 删掉无人使用的 .emoji-picker-empty（空态改由 nodeIcon.css 的面板自有类承担，且原 24px 留白过大）；261015：−11 删除底部清除条；261014 删除与内核表情面板耦合的三条全局覆盖，按实测收紧
  "styles/app/panels.css": { decls: 118, dupGroups: 0 },   // 261125 审计 M-02（来源侧下调）：121 → 118（−3）= .ln-list-item 上下文几何收编进 compat.css。   // 261114 用户点单：+9 = 回收站行「恢复/彻底删除」改浮动覆盖层（.trash-row-actions 绝对定位几何 + hover/选中/focus-within 显隐 + 三层底色随行状态 + 容器显形时点亮动作）：动作不再参与 flex 布局，标题/时间不再被两个按钮常驻挤压；属新增版面非覆盖回涨。   // 261112 task-105：+6 = 回收站文本区改为独立原生按键（button 复位：border/background/color/font/text-align/cursor；行改 role=group，不再用 role=button 包住子按钮）。   // 261112 task-89：+7 = 回收站行可读性（整行可点手型光标 + 文本 flex:1 0 96px 保底 + 徽标 5 条收缩/省略声明）；活实例 9237 实测两个徽标把文本挤成 0 宽（rowW 287.5 / textW 0），属修复既有行在窄分栏下的裁切，不改行几何。   // 260926：-1 = 删掉 `.history-panel{position:relative}`（它把 .floating-dialog 的 position:fixed 顶掉 ⇒ 拖拽用的视口绝对坐标退化成"相对居中偏移"，每次拖/点都把居中量再叠一遍、弹窗跑出屏幕；护栏见 floatingDialogCoords.test.ts）
  "styles/app/quick-notes.css": { decls: 683, dupGroups: 6 },   // 261125 审计 M-02（来源侧下调）：687 → 683（−4）= .ln-list-item__meta / .ln-list-item 小记上下文几何收编进 compat.css。   // 261125 审计 S-06（只降）：692 → 687（−5）= .ln-list-item__text 省略五件套 scoped 规则收进 compat.css 原语（见那边 +4）。   // 261111：+6 = 编辑态标签行并进动作行（标签靠左、按钮靠右同一行：标签容器 flex/flex-wrap/min-height/margin/overflow + 撑开用 spacer 的 flex）   // 261111：−2 = 删掉卡片 :active 缩放与它的 transition（用户点单：点击/选中不许抖动；按压反馈只留 kit 原语）   // 261111：+5 = 内核兜底预览与快路径对齐（藏掉「返回文档」控件 + 标题/引用/列表/表格的块间距对齐卡片节奏）   // 261111：+5 = 卡片预览字号统一（内核兜底 h1 收 15.5 / h2-h6 收 14 / ne-p 行高 1.68；dupGroups +1 = ne-heading-content 的 font-size/line-height 在 h1 与 h2-h6 两条规则里各写一次，属不同档位不是覆盖）   // // 261110：+7 = 时间线/卡片宽度自适应（单列 minmax(0,1fr) 轨道 + 卡片 min-width/overflow-wrap + 内核预览容器 min/max-width），用户报「小记展示要左右滑、要自适应可视宽度」；合法新增，非覆盖回涨   // 261105复审：+1小列表display:contents保留编辑组件；+8 大列表窗口定位，复用现有行/卡片样式。   // 261105：移除旧seg尺寸，原头部/按钮尺寸归shell。   // 261024：+46 = 快捷筛选对话框（时间档/自定日期/类型/标签包含排除/页脚）；+52 = 标签管理（行/拖拽柄/置顶/重命名/计数/空态/合并视图/页脚）+ 标签条「管理」入口；合法新增，非覆盖回涨。 // 261021：+48 = 小记页对齐语雀（写作卡定高 / 标签条右移 / 类型筛选 / 批量勾选框槽位 / 列表视图标签下拉 / 搜索框 / ⋯ 菜单 / 左栏头）；−2 = 去掉发布行快捷键/拖入提示；其余为新功能声明，未新增覆盖层   // 261020：+133 = 小记标签（筛选条 / 卡片 chip / 写作区标签行 / 候选选择器；标签集合从有效小记派生，无独立目录表）   // 261013：+22 = 自带表情选择器改**微信样式**（顶部分类条 + 浅灰底大格子 + 搜索行 + 空态；原来只有"表面 + 40 格按钮"3 条）   // 261010：+20 = 自带表情选择器（.quick-note-emoji-panel 表面 + 40 格按钮；内核那条路只插空卡）；+2 = 内核只读兜底（.quick-note-kernel-preview .ne-viewer 交回内容高度），合法新增非覆盖   // 261009 B1：+4 = 动作行「不收缩 + 换行」（flex-wrap/row-gap）+ 子项 .quick-note-composer-actions > * 的 flex/white-space（窄窗下标签在按钮内折行被裁，实测 1000px 档）；合法新增非覆盖回涨   // 260923 W1-L2：-3（260923）   // P7-c：并入 styles/quick-notes.css（选择器无交集 ⇒ 层叠等价）；原有：+24 列表版式、+30 媒体按类型、+49 卡片预览、+8 展开层限定、+19 卡片收起/展开、+98 列表页对齐云端（标签行/批量条/行⋯菜单/新建按钮）；+15 = 动作行改版（去掉两角布局的空占位，换成 --inline 靠右下 + 「取消」次级描边 + 卡片页脚内边距 + 展开态浮层）；260920：-48 = 删掉随「卡片预览改自研渲染」废弃的 .quick-note-image-grid / .quick-note-saved-images / .quick-note-saved-media 三套遗留规则；+1 = 分块视图卡片展开时退出定位上下文（展开层/页脚落到小记面板）；+8 = 展开态把保存失败/提示条抬到展开层之上（贴面板左下角的浮层）
  "styles/app/settings.css": { decls: 102, dupGroups: 0 },   // 261125 审计 S-03（只降）：103 → 102（−1）= 删 .settings-nav-item.active 的 background 死规则（同名取值由更高层胜出；最终取值属裁决点 D，未改）。   // P7-c：并入 styles/settings.css（选择器无交集 ⇒ 层叠等价）；260926：-2 = 删掉死规则 `.settings-resize::after` 与 `.history-panel .settings-resize`（旧缩放手柄遗留，全仓无引用；它正是 `.history-panel{position:relative}` 的来历）
  // 261115 A24：+1 = .dock-filter-row__inner:focus-within 内嵌焦点环（输入框自身 outline:0，此前键盘聚焦无任何可见信号）。
  "styles/app/shell.css": { decls: 351, dupGroups: 6 },   // 261125 审计 M-01（只降）：358 → 351（−7）= 删 .sidebar.sidebar-floating 浮卡面/边/影/圆角的 legacy 死声明（被 shell 层 chrome.css 同名声明压死，取值还各写各的）。   // 261125 审计 S-07（按职责归并，合法抬高接收方）：356 → 358（+2）= app-shell 栅格多态单源收进「壳层几何」块（④窄窗/⑤宽窗两组 grid-template-columns 自 misc.css/outline.css 收拢，来源侧各 −1；quick/ai/focus 三条本文件内移位不计数）。   // 261125 用户裁决 S-02（只降）：363 → 356（−7）、重复组 9 → 6 = 侧栏面板几何收单（A 平面版，零视觉变化）——删「卡片派」副本（.sidebar.sidebar-docked 的 0.5px 边/radius-card/双层阴影，3 声明）与被 compat 压死的 .app-shell.quick-notes-active .workspace 双写规则（4 声明，圆角单一来源 = compat.css）；border:0 与 background 的同值重复成员收进 compat 单一来源（改选择器不减声明）。 // 261123 用户点单「目录展开像访达一样丝滑」：360 → 363（+3）= .tree-children.is-animating（overflow + height 过渡，Finder 式展开动画的 DESIGN 登记例外）+ .tree-chevron（transform 旋转过渡）；reduced-motion 由 a11y 层白名单剥掉、组件无 reduce 分支   // 261120 用户点单「都统一白色」：+1 = .loading-screen（BrandLaunchMark 启动幕布）铺 --lake-bg-launch，与 boot 窗/首帧同色不闪。   // 261112 task-105：+1 = .app-shell.ai-writing-active 下把提示条抬到 composer dock 之上（bottom calc，全部用 --lake-space-* 令牌；只调位置不改视觉）。   // 261017 A 批（动效物理）：-1 = 删掉 .context-menu/.tab-switcher-menu/.sync-status-popover 的 lake-pop-in 入场（收编到 overlay 层的 .ln-overlay-surface，单一来源；旧 keyframes 同批删除）   // 261009 B1：+2 = .tree-row:focus-visible（树行是 div[tabindex]，落在 tokens.css 焦点规范之外 ⇒ 之前是浏览器默认环、颜色随系统走；就地补令牌环 + 负 offset，合法新增非覆盖回涨）   // 260923 收敛：-13 声明 / -1 重复组 = 大纲栏的壳层材质规则并回 features/outline/outline.css 单一来源   // 260923 W1-L2：-65 = 被 shell(层) chrome.css 同名选择器完全压制   // P7-c：并入 styles/shell.css（属性级交集为 0 ⇒ 层叠等价）；260917：另收掉 quick-notes 与基础层逐字重复的 margin 覆盖；260922：+1 = 非停靠态编辑区整体右移 53px 给左侧整边缩略图条让位（块手柄/标题折叠钮不再压缩略图；停靠态不加）——合法新增，非覆盖回涨   // 261112 Q1：删被上层压掉的 legacy 死声明后实测下降（审计 03 P1-1；明细见 scripts/ui-metrics.mjs 的 shadowedDecls）
  "styles/app/tabs.css": { decls: 170, dupGroups: 0 },   // 261123 win32 融合标题栏：167 → 170（+3）= .platform-win .tab-bar（左 10px + 右 138px 原生窗口控制按钮让位 + drag；mac 规则零变化）   // 261110：+1 = .tab-title 的 max-width: min(133px, 34vw)（用户点单：多 tab 长度取原 200px 档的 2/3；窄窗 34vw 副本从 misc.css 并入，故 misc.css 声明数不变）   // 260923 W1-L2：-9 = 被 shell 层 chrome.css 覆盖   // +1 = .tab-panels grid-template-columns:minmax(0,1fr)（根修：面板不被内容撑宽，多维表/表格才能横向滚动）   // 261112 Q1：删被上层压掉的 legacy 死声明后实测下降（审计 03 P1-1；明细见 scripts/ui-metrics.mjs 的 shadowedDecls）
  "styles/app/vendor-board.css": { decls: 7, dupGroups: 0 },   // 260916：84 条与 vendor/drawnix-react-text.css 逐字节相同的规则已删（改为直接 import vendor 文件），余下是我们自己的 board-card 包装层
};

/** 极简 CSS 扫描器：只取「叶子样式规则」的声明，跳过注释/字符串/声明型 at-rule。 */
function scan(css: string): { decls: number; dupGroups: number; emptyRules: number; emptyAtRules: number } {
  const props = new Map<string, number>();   // `${selector}||${prop}` → 出现次数
  let decls = 0;
  let emptyRules = 0;
  let emptyAtRules = 0;
  const n = css.length;
  const skipWs = (j: number) => { while (j < n && /\s/.test(css[j])) j++; return j; };
  const findBlockEnd = (braceIdx: number) => {
    let depth = 0;
    let j = braceIdx;
    for (; j < n; j++) {
      const c = css[j];
      if (c === "/" && css[j + 1] === "*") { j = css.indexOf("*/", j + 2); if (j < 0) return n; j++; continue; }
      if (c === '"' || c === "'") { const q = c; j++; while (j < n && css[j] !== q) { if (css[j] === "\\") j++; j++; } continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) return j; }
    }
    return n;
  };
  const walk = (from: number, to: number) => {
    let j = skipWs(from);
    while (j < to && j < n) {
      if (css[j] === "/" && css[j + 1] === "*") { j = skipWs(css.indexOf("*/", j + 2) + 2); continue; }
      const brace = css.indexOf("{", j);
      if (brace < 0 || brace > to) break;
      const head = css.slice(j, brace).trim();
      const end = findBlockEnd(brace);
      if (head.startsWith("@")) {
        if (!/^@(keyframes|-webkit-keyframes|font-face|page|property|charset|import|namespace|layer)\b/i.test(head)) {
          // 空的 @media/@supports 块同样是"清完声明没删壳"的残骸（留了占位注释的除外）。
          const body = css.slice(brace + 1, end);
          if (/^@(media|supports|starting-style|container|layer)\b/i.test(head) && !body.includes("{") && !body.includes(":") && !body.includes("/*")) emptyAtRules++;
          walk(brace + 1, end);
        }
      } else {
        const body = css.slice(brace + 1, end);
        let declarationsInRule = 0;
        for (const raw of body.split(";")) {
          const line = raw.trim();
          const k = line.indexOf(":");
          if (k <= 0 || line.startsWith("@") || line.includes("{")) continue;
          const prop = line.slice(0, k).trim();
          if (!prop || prop.startsWith("//")) continue;
          decls++;
          declarationsInRule++;
          const key = `${head.replace(/\s+/g, " ")}||${prop}`;
          props.set(key, (props.get(key) || 0) + 1);
        }
        // 空壳规则（`选择器 { }`）：清完重复声明后留下的残骸，白占解析与维护成本。
        if (!declarationsInRule && !body.includes("{")) emptyRules++;
      }
      j = skipWs(end + 1);
    }
  };
  walk(0, n);
  let dupGroups = 0;
  for (const count of props.values()) if (count > 1) dupGroups++;
  return { decls, dupGroups, emptyRules, emptyAtRules };
}

describe("CSS 多层覆盖围栏", () => {
  it("每个样式文件的声明数与重复(选择器,属性)组数都不超过基线", () => {
    const grew: string[] = [];
    for (const rel of FILES) {
      const css = readFileSync(path.join(SRC, rel), "utf8");
      const got = scan(css);
      const base = BASELINE[rel] ?? { decls: 0, dupGroups: 0 };
      if (got.decls > base.decls) grew.push(`${rel}: 声明数 ${base.decls} → ${got.decls}`);
      if (got.dupGroups > base.dupGroups) grew.push(`${rel}: 重复组 ${base.dupGroups} → ${got.dupGroups}`);
    }
    expect(grew, `以下文件新增了"多层覆盖"，请收敛到一处来源（见 HANDOFF §2.40/§2.41）：\n  ${grew.join("\n  ")}`).toEqual([]);
  });

  it("没有留下「空壳规则」（选择器 { }）——清完重复声明必须连壳一起删", () => {
    const shells: string[] = [];
    for (const rel of FILES) {
      const css = readFileSync(path.join(SRC, rel), "utf8");
      const { emptyRules, emptyAtRules } = scan(css);
      if (emptyRules) shells.push(`${rel}: 空规则 ${emptyRules} 条`);
      if (emptyAtRules) shells.push(`${rel}: 空 @media/@supports 块 ${emptyAtRules} 个`);
    }
    expect(shells, `以下文件留下空壳规则（260915 清理时留过一次，260916 已清除）：\n  ${shells.join("\n  ")}`).toEqual([]);
  });

  /**
   * 261021 事故护栏：vendor / 全局 CSS 只能经**入口**以 `layer(...)` 引入。
   *
   * 事故链：QuickNoteKernelPreview（懒 chunk）JS import 了 `@dlient/lakex-doc-react/style.css`。
   * JS import 出来的 CSS **无法带 @layer** ⇒ 该表以未分层身份落进文档，而未分层普通声明
   * 压过**所有**分层声明 ⇒ antd base 的 `body{font-family}` / `button{margin:0}` 把设置面板 ×
   * 顶离右上角、全站 UI 字体变系统栈（实测 159 个按钮/输入框被改写；dev 与 prod 的 chunk CSS 同病）。
   *
   * 钉两条：① 入口必须保留 `@import … layer(legacy)`（唯一允许的引入方式）；
   *         ② 桌面源码（src/mobile 除外：移动端没有 @layer）不许再 JS import 它。
   * 产物侧另有 scripts/css-audit/audit-vendor-css.mjs（挂在 npm run check:bundle）。
   */
  it("vendor 内核 CSS 只能经入口分层引入（JS import 会变成未分层，压过整个设计系统）", () => {
    const entry = readFileSync(path.join(SRC, "styles/index.css"), "utf8");
    expect(entry, "内核 CSS 必须由入口以 layer(legacy) 引入").toContain(
      '@import "@dlient/lakex-doc-react/style.css" layer(legacy);',
    );

    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === "mobile" || ent.name === "node_modules" || ent.name === "vendor") continue;
          walk(full);
        } else if (/\.(tsx?|jsx?)$/.test(ent.name)) {
          const src = readFileSync(full, "utf8");
          if (/^\s*import\s+["']@dlient\/lakex-doc-react\/style\.css["']/m.test(src)) offenders.push(path.relative(SRC, full));
        }
      }
    };
    walk(SRC);
    expect(
      offenders,
      `以下桌面模块 JS import 了内核 CSS（会以未分层身份压过 @layer）：\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });
});