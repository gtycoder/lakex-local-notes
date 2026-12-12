# LakexLocalNotes — 项目长期记忆（AGENTS.md）

> **当前分支 `tauri-rust-v2`**：已切换为 Tauri 2 + Rust；旧 Electron/Capacitor 源码与依赖已删除。本文后续关于 Electron/Capacitor 的架构/命令属于旧分支历史，当前以 `docs/TAURI-DELIVERY.md`、`docs/TAURI-STATUS.md`、`docs/TAURI-WINDOWS.md` 为准。

> 每次会话自动加载。接手顺序 **README → docs/HANDOFF.md → AGENTS.md**：README 概览、HANDOFF 唯一交接（当前状态/待办/坑）、本文长期红线与机制。
> **本文只写长期内容**：分支、commit、测试计数、当前焦点等易过期事实一律进 `docs/HANDOFF.md`；**不要抄会被改的数值**（令牌 hex、元素数等），以对应单一来源为准。
> **硬约束：≤64KB 指令预算**（超了尾部被截断）。新增前先删等量旧内容；已完成的研究/计划/审计不要搬进来。

## 1. 项目是什么

本地优先笔记应用：Electron 44.9 + React 18.3 + better-sqlite3 13 + 语雀 Lakex 内核 v1.99.0（vendored，已 pin）+ S3 同步（七牛 Kodo）。**本地是真相，S3 只是镜像。**

- 目录：仓库根（各 clone 位置不同；命令里用 `$(git rev-parse --show-toplevel)` 定位）；两端 = 桌面（macOS 优先）+ Android（Capacitor 8）；共享 `src/core`，UI 层独立（桌面 `ln-*` / 移动 `mb-*`）。
- 身份：productName `LakexLocalNotes`；npm `lakex-local-notes`；包名 `com.lakexlocalnotes.desktop` / `com.lakexlocalnotes.android`（iOS 预留 `...ios`）；数据目录 `lakex-local-notes-dev` / `lakex-local-notes`；私有协议 `lakexlocalnotes://app`；日志 `lakex-local-notes.log`。**保留不动**：`LAKE_*` 开发变量、`--lake-*` 设计令牌、`lakex` 内核名与 `.lake` 格式。
- Node **必须 24**（`$HOME/.nvm/versions/node/v24.18.0/bin`）；移动端另需 JDK 21 + Android SDK。
- 性能/规模验证按 **5k 文档 / 1 万附件** 测试规模（261123 用户裁决；别用「小库正常」下结论）；索引硬上限 10 万文档（`S3V3_MAX_LAKE_NOTES`）/ 2 万小记。
- 一级空间（两端同名）：**知识库 · 小记 · 标签 · AI 写作 · 日记**（桌面 ⌘1–5；可关闭的 AI/日记排最后，关掉后 1–3 连续）。

## 2. 长期方向与文档分工

- 长期焦点：同步/存储热路径的性能与健壮性、移动端编辑收口、可维护性（安全/IPC/资源服务/渲染层职责/测试覆盖/拆大文件）。**待办只看 HANDOFF §3**；先修 Critical/Warning；不在没有测试护栏时做大规模架构重写。
- **内核（lakex）资料检索顺序**（凡涉及内核 API/配置/命令必走）：
  ⓪ vendored 源码树 `vendor/lakex-doc-react/src/**` —— **按「能力」搜**（类名族 `ne-card-*` / `ne-ui-toolbar-*`；图标 `editor-main-*`；插入面板用 `quickInput` / `slash` / `cardSelect`，`insert-panel` 在 bundle 里 0 命中），别只盯运行时 bundle。⚠️ vendor 的 **React 包装层**（`LakexEditor` / `SvgIcon` / `ImageToolbar` / `BookmarkToolbar`）只挂在 `LakexEditor` 上，而我们直接 `Doc.createOpenEditor`（`lakeRuntime.ts`）⇒ **该层从不运行**；`BlockHoverHandle` 是唯一自挂例外。按能力找，不要按调用栈找。
  ① **官方出处优先** `docs/lakexEditor-developer-docs/`（75 篇官方镜像）：先确认官方有没有该能力与语义，有就走官方途径，别反编译猜用法、别写私有 hack。
  ② **本项目契约** `docs/LAKEX-CONTRACT.md`（已核实行为 + 调试速查）：**新观测必须回填此处**，别只留在 HANDOFF 或代码注释。
  ③ **源码字典** `lake-editor-main/`（第三方 VSCode 插件）、`lake-main/`（lakejs 社区版，**序列化方言已分叉、结论不可套用**）。**最终仲裁 = vendor bundle + 运行时实测**（冲突以实测为准）。
- 内核 vendored 并 pin（v1.99.0）：**不要随意升级**；必须改行为按 `vendor/lakex-doc-react/LOCAL-CHANGES.md` 最小改；**不清理依赖侧冗余/未用路径/死代码**（不要再提议）。
- **闭源内核分发**：三处 vendored 产物随仓库与构建产物公开分发（未获授权，风险自担，见 `NOTICE`）。双远端：Gitee `origin` + GitHub `github`；**remote 不入库** ⇒ 每个 clone 跑 `npm run setup:remotes`；`git push origin <branch>` 双推，**GitHub 只在推 tag 时打包**；`backup:lakex` / `setup:lakex` 做仓库外归档与恢复。
- **表格 = Univer**（`@univerjs/*` 精确锁）：动前读 `src/features/usheet/usheetKernelContract.ts`（每处触点写了失效表现）；升级只走 `docs/USHEET-UPGRADE.md` playbook（`univerContract.test.ts` + `scripts/usheet-kernel-probes.mjs`），一次全升、**不要 npm update**。
- **依赖补丁 4 处 / 两个目录（不新增）**：`patches/` 3 处（`@univerjs+ui` 浮层容器/标签收起、`@plait+draw` 画板蓝点快创、`lakex-drawnix` 删除按 UA 过滤 hand 工具 ⇒ 移动端工具条与桌面同款）+ `vendor/lakex-doc-react/patches/` 1 处（`@xiangfa+mindmap` 的 `disableAutoFit`）。重建 = `PATH=/usr/bin:$PATH npx patch-package --patch-dir patches`（vendor 侧换目录）；**补丁打上但未命中不会报错**，必须逐条验语义（如 drawnix 升级后 grep 计数 = 0 且设备出现「手形工具 — H」）；**除这 4 处不再新增 patch**（新增先过 §3#17 并登记作用/重建/升级验法）。
- 多维表行窗口：动视口/屏外交互前读 `docs/BITABLE-VIEWPORT.md` —— 记录全集不裁剪，主表/选择器共用一套有界行窗口；只读与保存/历史协议不因性能改动放宽。
- 文档分工：README 概览（不维护进度/计数）· HANDOFF 唯一交接 · AGENTS 长期红线；**已完成的研究/计划/spike/审计直接删**（git 可查），不建 archive。

## 3. 核心设计原则

1. **本地是真相，S3 只是镜像**：数据不丢由本地保证（回收站软删保留文件、历史快照、恢复标记），S3 只做多端同步。
2. **删除必须传播（墓碑权威）**：目录强一致性是同步的基础。
3. **删除压编辑（v3：删除 = 缺席）**：云端没有墓碑；B 以本地基线判定该文档在云端已缺席即不再上传（继续编辑是在错误方向工作）；被删侧本地编辑**强制留历史快照**；小记不备份（随手记语义）。
4. **恢复是唯一显式例外**：写恢复标记（`notes.restore_pending_at` / `quick_notes.restore_pending_at`）→ local-wins → 上传覆盖并传播；标记在 `markSynced` 清除（残留 ⇒ 墓碑永胜失效）。
5. **删除不带云端内容副本**：Lake 彻底删除当轮清空索引条目 + 正文 + 附件 + 资产声明，恢复只能靠本机回收站或本地历史；被他端判定缺失的本地副本保留在回收站（可恢复）。**回收站 ≠ 墓碑**：移入回收站 = 软删除（移到「回收站」笔记本，索引保留 `trashedAt`、正文/附件不删、**不写墓碑**）；**删除 = 整棵子树一起软删**（桌面 `trashLifecycle.deleteTreeNode` 级联；移动 `trashNote`/`trashTreeItem` 同口径，**note 也可作父节点**，文档下可有多级子文档）；对已 trashed 节点重复删除必须**幂等**（不改 parent，否则批量删除顺序会把子树拆成多个回收站根）；purge/restore 用 `parent_id` ∪ `deleted_from_parent_id+trashed_at` 两路边集合；purge 才是墓碑。曾持有副本的端在拉取时把副本留在回收站并标「云端已删除·仅本地」（只读、可恢复、**不参与 S3**，唯一例外是显式恢复）；从未持有过的设备无法恢复（用户接受）。回收站自动过期默认 **90 天**（`trashAutoPurgeDays`；cloud_deleted 副本不豁免）。
6. **同步顺序**：先拉远端（带冲突判定地合并）→ 再推合并后的本地。
7. **不为旧数据写兼容/迁移**：判据 = **「这些数据能否删了重建？」能，就绝不写兼容**。
8. KISS/DRY；不引入未经验证的抽象、不加无谓依赖（见 17）。
9. **多表写必须事务**（`db.transaction`）。
11. **资产存在性 = 远端声明差集（v3：每篇文档一份不可变声明）**：`meta/assets/{noteId}/{declHash}.json` 是「该文档云端在用集」的权威快照（先对象后声明），索引 `assetsHash` 指向它；**禁止逐对象 HEAD/GET、禁止「本机记过 = 已上传」的持久缓存**；上传只对声明缺失资产 PUT，声明**永远全量**；下载同样走差集（本地实扫 size+sha256 跳过），`active→trash` 仅在**实读正文 sha256 相等**时复用。恢复/预览补拉走 `core/s3v3AssetBackfill.ts`。
12. **兜底「未分类」笔记本 = 固定 id + 惰性创建（认 id 不认名字，261113 用户裁决）**：id 单一来源 `core/syncDecisions.FALLBACK_NOTEBOOK_ID`（`notebook-uncategorized`），跨端必须同一本（旧实现每端 uuid() ⇒ 云端累积同名分组、孤儿文档父关系来回翻）；只在「真正回落」时创建。**用户自建的笔记本（哪怕标题也叫「未分类」、哪怕本地只有这一本）一律不动** —— 笔记本名称允许重复，判据只认 id；旧版随机 id 的兜底**不做迁移/收编**（不碰用户数据，多一本同名本无害）。护栏 `electron/fallbackNotebook.test.ts`。
13. **S3 并发上限 = 12**：传输池默认 `DEFAULT_TRANSFER_CONCURRENCY=12`（硬夹 32）、`deleteMany` 并发 12；**不得**为吞吐调到 16+（provider 限流 / 移动端内存）。
14. **桌面 UI = 自有设计系统**（规格 `docs/DESIGN.md` + `.impeccable/design.json`）：
    - **令牌唯一来源**：颜色/圆角/间距/字号/动效只用 `--lake-*`，定义在 `src/styles/themes/*`；**颜色字面量只允许出现在 themes/**；字号用 `--lake-font-size-*`（离档向上取档）。令牌数值以 themes 为准，**本文不抄**。
    - **同一个交互语义，全仓只能有一套视觉与几何**：改前先 grep；权威单一来源 = `kit.css` 的 `ln-*`（`.ln-row` / `.ln-menu__item` / `.ln-iconbtn` / `.ln-tabs` / `.ln-input__field` / `.ln-btn` 梯队 / `.ln-ellipsis` / `.ln-imgfill` / `.ln-tip`）；浮层 = `components/ui/Overlay.tsx`（**不要手写 createPortal**）；浮层定位 = `usePopoverPosition` + `topMenuPosition.placeVertical`（**禁止估算高度自夹**）；分隔条 = `components/ui/SplitHandle.tsx`；附件/图片 = `AttachmentChipList` + `FileKindIcon`/`fileKindOf()`；表格与多维表「添加」= `.bt-add-round`；Markdown = `components/ui/markdown/MarkdownView.tsx`；AI 正文/落库/解析/消息模型 = `AiMessageBody` / `selectionToolbar/aiResultOps` / `electron/ai/aiContentResolver`（跨 IPC 只传引用，字节只在主进程）/ `core/aiProviders`；选色 = `core/colorPalette.ts`。判定只认 `scripts/css-audit/audit-lookalike.mjs` 与 `audit-primitives.mjs` + 实机几何。**已结案别立项**：面包屑链接 `.protyle-breadcrumb__item` 与小记行主区 `.quick-note-index-main` 是行内可点文本条目，**不并入** `.ln-row`/`.ln-input`。
    - **按钮 = 统一梯队（261110 用户定稿）**：4 语义 `--primary`（主操作实心）/ `--outlined`（主题色框+主题色字）/ `--secondary`（中性框）/ `--ghost`（无框）+ `--danger` + `--link`；尺寸只两档（默认 / `--compact`）；六态（default/hover/active/focus-visible/is-selected/disabled）；设置页按钮不再单列 `--settings` 变体。**移动端独立实现 `mb-btn` 同一模型**（UI 两端独立，不共享组件/CSS）。
    - **层序即优先级**：`@layer vendor, legacy, tokens, kit, shell, feature, overlay, a11y`；新样式写进对应层压旧样式，**不靠特异性/!important 取胜**；`vendor` 层由 `scripts/vendorCssLayer.ts` 自动填充（**不要手写规则进 vendor**）。`!important` 桌面守允许清单（`ui-metrics.mjs` 的 `IMPORTANT_ALLOWLIST`，逐条写明压谁；清单外新增直接失败、只许降；移动端棘轮）；唯一例外 = 压内核/第三方写进 element 的 inline style 或压 legacy 的 `!important`，且必须写理由。
    - **改落点**：就地改，禁止层层套覆盖；组件里不写 `style={{}}`；图标只用 lucide（描边 1.75），禁 emoji/系统字形。
    - **两条护栏**（改样式必跑）：`src/styles/cssLayers.test.ts`（逐文件声明数/重复组只许降）+ `node scripts/ui-metrics.mjs`。
    - **文字色阶**：`--lake-text-*` 按「实际会铺到的最浅/最深表面」标定；`--lake-text-4` 是**有意的 3:1 档，不要提亮**；文字一律 `--lake-accent-text`，`--lake-accent` 只做图形/边框/焦点环/底纹。
    - **死 CSS 判定**（`scripts/css-audit/audit-dead-css.mjs`，报告非门禁）：判「没人用」必须排除①内核/第三方命名空间（`ne- ant- lakex- plait- univer- b3- fn__`）②动态拼接类名（串中间的拼接也要算）③设计词表（`kit.css`/`themes/`/`fonts/`/`kernel-theme.css`/`compat.css`）。只删确认无人施加的规则。
    - **思源层与类名已清零（261022）**：`src/b3/**` 已删，产品代码 `.b3-*`/`fn__*` 已改 `ln-*`；**不要再引入**；AGPL 署名保留在设置页「关于」与 `compat.css` 文件头。
    - **设置页**骨架 `.config-*` 由 `compat.css` 定义；**每加/改一行必须同步 `settingsSearch.ts` 的 `SETTING_ITEMS`**（`settingsSearch.test.ts`）。
    - **碰内核**：内核用 `focus()` 聚焦普通 `div[tabindex]` 时要补我们自己的 `:focus-visible` 环；碰到库的**模块级单例**（缓存/标志位）判据必须限定在本实例容器内（`.contains(document.activeElement)`），多实例会串台。
    - **自写「外点关闭」必须放行嵌套浮层**：`<Submenu>` 这种二级菜单是 `HoverPopover` 的**独立 portal 表面**（不在父菜单 DOM 里）⇒ 任何 `pointerdown`/`mousedown` 外点关闭一律用 `components/ui/Overlay` 的 `isInsideOverlaySurface()`（`[data-context-menu]`）豁免，否则父菜单先在 pointerdown 卸载、子项 `click` 永远到不了 `onClick`（261112 顶栏「导出」六项全灭；护栏 `hooks/useTopMenus.render.test.tsx`）。
    - **第三方焦点视觉归属**：`tokens.css` 全局 `:where(input, textarea, select, [role=button]):focus-visible` 只服务自有控件；第三方编辑器宿主（`.usheet-editor` / `[data-lake-univer-floating]` / `.lake-editor-mount` / `.ne-overlay-container` / `.board-editor`）由 `src/styles/vendor-focus.css` 收口（否则就是「输入框两层/三层边框」）。新增宿主两处一起补：`vendor-focus.css` 的 `:is()` + `vendorFocusProbe.ts` 的 `VENDOR_HOST_SELECTORS`（dev 下 `window.__vendorFocusProbe()` 空数组才算干净）。
    - **观感红线**：边框一律 **0.5px**（例外：焦点环 2px / 对勾 / 进度环 / 画板笔迹；**文档正文与编辑器内部等内容区不参与统一**）；动效**只保留入场与位移**、统一 `ease-out` 250ms、**不做装饰性过渡**（hover/颜色/背景/边框瞬时切换）；界面文案**不用中点「·」作分隔符**；圆角与阴影克制（同一面「边 or 阴影」二选一；贴角内层走同心圆角，见 DESIGN Shapes）。
15. **「已彻底删除」的判定必须永久**：云端索引没有该 id 就是删了；判据 = 设备本地基线 + 持久删除意图（`state.intents`），不依赖云端墓碑。本地 purge **无条件**清索引条目并删前缀对象（`objects/{id}-`、`assets/{id}/`、`meta/assets/{id}/`）；被他端判定缺失的副本保留进回收站并打「云端已删除·仅本地」徽标；小记另有 `purged` 数组表示不可恢复删除。
16. **任何打开文档的入口先判 `isGoneNote({parentId, trashedAt, syncState})`**（`core/syncDecisions.ts`）⇒ 已进回收站/被他端 purge 则**只读 + 横幅 + 保存被拦要明说**，绝不静默丢弃编辑；恢复走 `handleTrashRestored`。**`trashedAt` 是必传项**：删除笔记本时只有根节点的 `parent_id` 移进回收站，子文档 `parent_id` 不变、只标 `trashed_at`（`trashLifecycle.deleteTreeNode` 级联）⇒ 只按 `parentId` 判会漏掉整棵子树的回收站文档（261114 现场：删光笔记本后重启仍自动打开回收站里的欢迎文档）。同类判据必须一起改：`store.bootstrap()`、`readNote`、`getNoteDigest`、`noteRef.isNoteRefGone`；**移动端同源**：`mobile/data/noteRepository.noteGoneState` 必须返回 `trashedAt`，保存屏障命中 gone 走 `discardTab + cancelAutoSave`（明说可恢复）；**启动快照只收「`trashed_at IS NULL` + 未 purged + 父节点在位」的活跃文档**，`schemaInit.seed()` 只在全新库种欢迎笔记（有墓碑/默认笔记本不在位都不种），启动自愈清「已 purge 又被复活的幽灵行」。
17. **拒绝迎合式找需求（红线）**：非 bug 改动三问缺一不做 —— ① 问题真实存在（有复现/数据/历史证据）？② 不做会付什么代价？③ 收益是否明确大于新增复杂度？**过度设计信号**：为「统一/优雅/以后可能」加抽象层、把两个本就不同的东西强行合并、用新依赖解决旧依赖能解决的问题、收益只停在「代码更整洁」、只给方案不给反对意见。**宁可少做；不确定先问「这是真问题，还是我想做的？」**
18. **不清理 vendor/依赖的冗余、未用路径、死代码**；必须改行为按 `vendor/lakex-doc-react/LOCAL-CHANGES.md` 最小改动。
19. **多维表条件求值单一来源**：视图筛选 / 关联选择器临时筛选 / 条件填色统一用 `BitableFilterRule/Node`、`filterOperatorsFor()`、`evaluateFilterNode()` 与共享编辑器；字段取值走 `bitableFieldValue()`；**禁止**为某个视图另造操作符/空值语义/条件 UI；填色的 `cell/row/column` alpha 混色与 `rowSide` 语义不得改。
20. **云同步只有一套状态判据（`src/core/cloudState.ts`，两端共用）**：`cloudStateOf()` → `unconfigured|offline|manual|auto`；`canTouchNetwork()` 是「能不能出网」的**唯一**判据，`isCloudActive()` 是 UI 判据。**关闭云同步 = 完全没配置**（任何路径不出网）；离线文案统一 `cloudStateHint()`；恢复**不等网络**。**开启闸门（261114 用户裁决）**：没配置 S3 或没通过连接测试 ⇒ **不能开启云同步**；开关点击只给「先测试通过才能开启」的提示、**不下发 enabled**；判据与文案单一来源 `core/cloudSyncGate`（两端共用），桌面**不得**再「点开启时自动测试一次再开」。「启用云同步」默认值 = 是否已配置 S3（桌面 `settingsRepository.getSyncSettings()` 的 `hasS3Settings()` 与移动 `context.readSyncSettings()` 同口径）。护栏：`electron/settingsRepository.test.ts`、`electron/syncDualAB.test.ts`、`src/mobile/bridgeCloudState.test.ts`。
21. **门禁分层（两端各自对应）**：
    ① **每次改动都跑**（计数见 HANDOFF §1）：`npx tsc --noEmit` + 相关 `vitest` + `git diff --check`；改样式加 `ui-metrics` 与对应侧层围栏。
    ② **只有动了视觉/设备那一层才跑样式/设备装置，且只跑受影响的 1~2 个态/屏**：桌面 `check-stylesnap.mjs --states`；移动 `check-mobile-snap.mjs --states`；多维表 `npm run check:bitablesnap`。**全量**只在换夹具、改装置、发版前跑。
    ③ **动了外壳几何/构成，或重灌夹具 ⇒ 必须先重烤基线**（`--from <warm>.json --write-baseline`），否则下次全量必红。
    ④ **移动端改动 ⇒ 先装包再交付**：动过 `src/mobile/**`、`android/**` 或影响移动端渲染，交付时先 `bash scripts/android-build.sh --sync --install`（装 `lake_mobile`）让用户当场验收。
    顺序恒定：**先本地 → 再定点 → 最后全量**。
22. **依赖准入**：新依赖**四问缺一不引入**（先过 §3#17）—— ① 解决已验证痛点（有实测证据，不是「更优雅/以后可能」）？② 会否引入第二套样式/令牌/preflight（撞 14）？③ 体积/离线/许可/打包成本算过？④ 退出成本与护栏（门禁覆盖、删得掉）？
    - **禁止第二样式范式**：不引 Tailwind（preflight 打穿 1.25MB 内核 CSS 与 Univer DOM，且写进 className 会让门禁失效）；**shadcn/ui 不引**（同上 + 语义变量要再映射 `--lake-*`）；**Motion 不引**（禁 rAF 门控、绕过 reduced-motion、layout 动画留 transform 祖先破坏 fixed；28.4KB gzip）；**dnd-kit 不引**（4 处拖拽都有领域语义、长按与滚动共存相悖、`DragOverlay` 替换定稿浮层；16.7KB）；**react-resizable-panels 不引**（不覆盖浮动 8 向，`SplitHandle` 已有护栏）；**Zustand 不引（未取证）**。headless 库（Radix）是唯一例外：仅未来新复杂控件且包自有 API/CSS，不替换现有浮层/选择器/分隔条。**Lucide 维持**唯一图标源（保持 devDependencies）。
23. **写路径守卫分层（261112）**：面向用户的策略守卫（回收站/purged 拒写、保存版本守卫、需显式恢复）**只能放在入口层或专用同步镜像写路径**（`saveSynced`/`saveSyncedNote`/`applyRemoteNodeIcon` 一类），**不得下沉到两端共用的底层写函数**（`save`/`move`/`setNodeIcon`/`saveNote` 等被 U/S/I/R/M 多方调用者）。事故：F04 回收站拒写下沉 ⇒ 本地回收站行接收他端正文时抛错 ⇒ 整轮 `syncNow` 失败、设备永久卡死；G3 图标守卫同型。**新增写守卫必须声明调用方分类：U 用户 / S 同步 / I 导入 / R 恢复 / M 维护**（写清哪类允许、拒绝或走专用路径）。契约与 G1–G18 越界清单 = `docs/SYNC-PROTOCOL.md` §9.6（含 261112 搬存附注）。
24. **位置与内容正交（261112）**：`parentId`/`trashedAt`/`deletedFromParentId` **以云端基线做三方合并，独立于内容判定**（`src/core/s3v3/plan/positionMerge.ts`）：本地动→本地赢且必须发布（纯移动轮 `indexChanged`）；远端动→`apply-position`（只改位置）；两边都动→条目 `updatedAt` LWW；无基线不判。配套红线：**恢复历史版本 = 内容动作**，不改 `trashed_at`/`parent_id`；**purge 必须整棵子树彻底删除**（`parent_id` ∪ `deleted_from_parent_id+trashed_at` 两路边集合）；**协议没有独立位置时间戳是已知近似——不要偷偷加 wire 字段**（要加先改协议并评审）。契约 `docs/SYNC-PROTOCOL.md` §9.5/§10.3。
25. **日记本固定不可变（261112 用户裁决）**：日记本 = 像回收站一样的**固定特殊笔记本**，**不可取消、不可删除**。①**不得重新引入「取消日记标记」**：无 IPC/UI/写路径；`space` 只允许 `null → diary` 单调升级，**禁止 `diary → null`**（发布/导入/恢复同样拒绝）。②日记本**不可删除**、**不作为移动目标**、**不可排序**——内容顺序是**固定派生顺序**（年 → 月 → 日期），`sort_order` 不可由用户编辑；**允许改名与换图标（261113 用户裁决：只开放这两项）**——仅限**日记本节点本身**，日记子树里的**年/月分组与日记条目仍不可改名 / 换图标**（通用改名/图标 IPC 对非本体的日记子树必须拒绝）。③跨空间只允许**单篇条目**的两个出口（**两端都有、同名同语义**：桌面条目右键 / 移动端条目 ⋯；底层都是普通文档/普通笔记本，UI 只控制样式与能力）：**转为文档** = 把这篇日记**移动到**知识库其他笔记本（同一 note，正文/历史/回收站/索引跟随，不删；共享弹窗只选笔记本、标题默认日期可改、先 move 再 rename、失败可见）；**转为小记（261113 用户裁决 = 复制 + 原稿进回收站，可恢复）** = 用这篇日记的**原 Lake 正文**创建一条小记（新 id），图片/附件**复制**到小记资产作用域（`/<noteId>/` → `/quick-notes/<id>/`，**原资产保留**），随后日记原文**移入回收站**（软删、**可恢复**、不是 purge）。**卡片零剥离**：同一内核 Lake 正文原样承载（画板/自定义块/公式等全部保留；`droppedKinds` 字段恒空，不再有白名单/扫描）。唯一前提 = 正文引用的资产文件必须在（缺失则整篇拒绝、原稿与其它资产原样保留）。**非 doc 类型（表格/多维表/画板/手写板）整篇拒绝**。**不支持反向移入**日记本。④改动本约束必须**用户裁决**并同步本文件 + `docs/DIARY.md`。

## 4. 关键机制速览

- **S3 协议 v3（261026 转正）**：云端只有 `meta/pointer.json` + 两个不可变索引（`meta/index/{hash}.json` / `quick-notes/meta/index/{hash}.json`）+ 每篇文档资产声明 + 内容寻址正文/附件；**无墓碑、无 manifest 链、无全局资产清单**。发布 = 写索引 → 取锁 → 读回 pointer → 写 pointer（无 CAS，靠锁 + 读回 + 重试）；零变更轮只读 pointer。深度清理 = 列举对象与当前 pointer/索引/声明对比删孤儿（`deepCleanup`）。旧 `manifests/latest.json` **不读、不迁移、不删除**（孤儿）。核心纯逻辑 `src/core/s3v3*.ts`（v4 编排内核 `src/core/s3v3/commit/*` + 单 DeviceStore，261029 收口）；适配器 `electron/s3v3/*`、`src/mobile/v3/*`。迁移零基线 = 合成 bootstrap 合并底稿走三方合并（`docs/PORTABLE-TRANSFER.md` §3.1），**绝不落拉全轮**（会物删小记/假删文档）。
- **冲突判定 = 内容/位置/锁三套独立三方合并**（`core/s3v3Decision.ts` + `s3v3Merge.ts` + `s3v3/plan/positionMerge.ts`）：base×local×remote；内容顺序 = 恢复标记 → 本地删除意图 → 缺席/新增 → contentHash（位置/锁见 §3#23/#24、`SYNC-PROTOCOL.md` §9.5/§9.8）；远端已发布 ⇒ 远端胜，被覆盖版本先 `createHistorySnapshot`；设备基线 `sync-v3/baseline.json.gz`（**移动 = `sync-v3/baseline.json.gz.b64` 文件**；`sync_v3_state` 行只存意图/信封）**绝不上传**。`folders[]` 必填；手动同步只发触发窗口、自动同步广播所有窗口；同步/GC/深度清理共用 `enqueueMaintenance` 串行队列。v3 资产按每文档声明差集并发传输（`runPool`，并发 12）；上传失败的笔记本轮不进新索引。
- **macOS 应用菜单**：只 darwin 装，role 打底 + 中文 label；「设置…（⌘,）」只 `webContents.send(open-settings)`（主进程不造窗口）；标题取 bundle `CFBundleName`（`app.setName` 改不了）；**不做**多窗口切菜单/自定义热键/i18n。
- **壳层双 origin**：打包版 = `lakexlocalnotes://app`（`appOrigin.ts`/`appProtocol.ts` 服务 `dist/`），dev 走 vite。**判页面来源禁止比 `URL.origin`**（非特殊 scheme 恒为 `null`）⇒ 比 scheme+host（`isAppOriginUrl`）；资产白名单/ACAO 同时放行 `APP_ORIGIN`。**主进程 external 从 dependencies 派生**（+`@smithy/`），别写死清单。
- 小记独立前缀 `quick-notes/` + 独立库 `quick-notes/metadata.sqlite3`；标签目录只在小记标签库（261107 起桌面文档标签关系也已迁入）。
- **日记空间（261109）**：日记 = 普通 Lake 文档（「日记」笔记本 + 标题即日期 `YYYY-MM-DD` + 年/月两级 group），wire 标记 `folders[].space`（**不用 `TreeNode.kind`**；发布显式写、非日记写 `null`）；文档树不显示日记本（不提供排序入口；改名/换图标口径见 §3#25②）、不打标；搜索复用 FTS（不新增索引）；打开某天由主进程/数据层重新 plan + 单事务。**日记本固定不可变（不可取消/不可删除/不作移动目标）见 §3#25**；契约只看 `docs/DIARY.md`。
- **编辑锁 = 只读（261113 真实桶复验）**：锁**只锁本地编辑**，不拦同步；锁本身随同步上传，他端收到后同样只读。守卫**只放 UI/入口**（EditorTab/MultiTabEditor 的 readOnly + 保存直接 return），**不得下沉到共用写函数**（同步 apply 必须能把正文写进已锁定的行，否则他端编辑永远落不到锁定端；audit electron/s3v3/lockPropagation.test.ts L4 已钉）。真实桶 C3 复验 = UI 路径 PASS（编辑器当场翻只读 + 打字不落 DOM）。
- **编辑器「本机视图」= 设备本地**：当前工作表/缩放/选区/滚动/折叠/画板视口**不进正文、不标脏、不进 S3**；表格列宽行高隐藏冻结、多维表视图配置仍属文档数据；`onDirty` 只在正文真变时触发。**表格语义（261104 用户裁决）**：排序、冻结、单元格/行列保护 = 文档数据；阅读态只读（排序/冻结回编辑态做，不提供移动端保护入口）；阅读态筛选是唯一例外（只本机、绝不写正文）。
- **标签顺序 = 设备本地（261105）**：标签目录与单条顺序不参与同步；标签置顶已删除（不要恢复）；默认顺序 = 新的在前（`createdAt DESC`）→ 名称，拖拽后本机记 `device_state.quick_tags_manual_order`、新增追加末尾；wire 上 `tagIds` 是排序后的集合（顺序不传播）。文档标签关系随索引 `tagIds/tagsUpdatedAt` 同步（集合 + 版本 LWW）；**发布时有版本就必须显式写 `tagIds`（空集合也写 `[]`）**。
- **标签删除 = 缺席（261105；S3 列表红线）**：云端 `tags[]` 只出现 active 标签，**禁止墓碑进索引**；删除 = 本机物理删行 + 清 `tag_links`/`tag_link_versions`，跨端靠「基线有 / 远端缺席」，删除压编辑；离线删除用 `device_state.tag_deleted` 抑制远端重发。**不要再引入标签墓碑/`deletedAt`**（26125 迁移清理批已删旧墓碑迁移）。
- **同步记录账本 = 设备本地审计，不进 S3**：只记三类「远端覆盖本地 / 他端删除 / 保存时磁盘被改」，桌面/移动各一张本机表（500 条 / 90 天轮转）；恢复走历史快照 → 标 local-wins 重传；**后台同步绝不弹窗**，只给角标 + 列表。
- **容错与自愈契约 = `docs/RESILIENCE.md`**（判据/降级/取证单一来源）：**新增失败面必须回填**；同一失败面只允许一套判据（坏正文 = `core/docBodySafety`；DB 完整性 = 桌面 `electron/startupRecovery` / 移动 `src/mobile/data/dbHealth`）；「解析失败」路径**禁止写回**；坏库必须给可操作出口；后台定时任务单飞；同步窗口内本地动作优先。
- **编辑器「打开 = 只读」**：打开文档不得因序列化/规范化差异写盘、标脏或触发同步。usheet 三件套：`normalizeUsheetWorkbook`（写入/比较的规范形式）、首次 flush 只对齐基线（`baselineSettledRef` + 内容输入判据）、capture 无真实改动/改回原样时返回磁盘原文；护栏 `usheetOpenReadOnly.test.ts`。移动端 usheet 保存路径已接同一 helper。
- **手动删数据（正文文件缺失）**：`store.readNote` 遇 ENOENT 返回 `bodyMissing`（**不抛错**）⇒ 启动跳过 + 打开时只读面板（历史恢复/重新读取/关闭）；同步**绝不上传空正文**；资源页「缺正文」按「可云恢复 / 仅历史 / 无备份」分组处理；**不要**退回「每次打开都弹 ENOENT」。**小记没有历史快照**：恢复只有云端镜像或搜索索引全文缓存（判据 `missingQuickNoteRecovery`，入口资源页「缺小记」）。移动端（261104 B-lite）：缺正文**不打开** + 同源 toast（每篇每会话一次）；入口 = 设置→资源管理；**不做**移动只读编辑器。
- **多维表导航 = 设备本地**：`activeTableId`/`activeViewId` 不写正文（序列化恒写第一张表/第一个视图），只写 `localStorage`（`lakex-local-notes-v3.bitable-nav.<noteId>`）。
- **互斥域**（判据 `src/core/maintenancePolicy.ts`；移动 `mobile/sync/maintenanceLocks.ts`）：**写域** / **维护域**（syncNow/GC/资产补拉）/ **高优先域**（`syncQuickNote`，`PRIORITY_OPS`）。三条不变量：**I1** 网络往返不得持有写域；**I2** 跨网络窗口的「读 → 标记/落地」靠「未变才标 / 未变才应用」（内容 hash），不靠全局互斥；**I3** 同域串行、**禁止同域嵌套**（`KeyedAsyncQueue` 无重入 ⇒ 自锁）。
- **同步要「看得见」**：移动端「上次同步（时间/结果/失败原因）」落盘并常驻设置页（`mobile/sync/syncStatusStore.ts`；**写入点唯一** = `bridge.syncNow()`）；桌面 `SyncStatusPopover`。
- **S3 配置迁移（261017）**：桌面导出 `.json` → 手机选文件导入；内层 = `src/core/s3ConfigTransfer.ts` 的 `LLN1.` AES-GCM 迁移码（**仅防误读、不是安全边界**）；桌面在**主进程**弹框/解码（渲染层不接触明文 Secret）。
- **开/关应用各同步一次**（`autoMode !== manual`）：桌面 = 就绪 + `before-quit`；移动 = 就绪 + 回前台 + 进后台 best-effort；判据 `core/syncModes.ts` 的 `shouldSyncOnOpenClose()`。**两个例外**：① 长按图标「小记」入口 = 假单独模块（会话内不主动同步，只有「保存并同步」出网）；② 点「保存」而非「保存并同步」= 用户不着急 ⇒ **不得**补隐式推送。能不能出网仍另走 `canTouchNetwork()`。
- **AI 助手默认关**：桌面 `src/lib/aiEnabled.ts` 与移动 `src/mobile/ai/aiSettings.ts` 同口径（localStorage `=== 1`，存储不可用 fail-closed）；关闭 = 任何路径不出网，配置与 Key 保留；入口仍可见。改默认值要同时改两端 + 测试。
- **小记「保存并同步」= 单条快路径（261110 用户定稿；唯一自同步特例，替换 261026 的「整轮兜底」口径）**：只推当前这一条 —— 最短链 = pointer → quick-notes 索引（合并语义必需）→ 本条正文/资产 → 新索引 → pointer → **只更新本条基线**；**不拉 lake 索引、不处理其他待同步、不跑整轮**。**实现 = 独立管线 `runQuickPush`（`src/core/s3v3/quickPush/pipeline.ts`，11 次请求 / 重复点 1 次；引擎只做薄委托，整轮 sync/pull/apply **不感知**这条快路径）**：桌面 IPC `sync_quick_note` 走 `serializedQuickPush` 高优先门（**不要排进 `enqueueMaintenance`**）；移动 `bridge.syncQuickNote` 走 `runPriority`。回退整轮只限「无 pointer / 无基线 / epoch·generation·lakeCommit 不符 / 远端墓碑且无恢复标记」，且如实回传 full-sync；失败不写基线、不标已同步；重复点内容未变 ⇒ 0 上传、0 发布。UI 主按钮仍是「保存 / 小记一下」，「保存并同步」是普通按钮，云同步关闭置灰 + 给理由；护栏 `quickNoteSyncGate.test.ts`、`quickPushFastPath.test.ts`（两端）、`quickNotePushPriority.test.ts`；契约 `docs/SYNC-PROTOCOL.md` §12.3。
- **小记预览 = 快路径 + 内核只读兜底**：自研解析器（`quickNotePreviewParser.ts`）只画纯文字/列表/媒体（零内核实例）；出现它还原不了的块 ⇒ 整条卡片交给内核只读视图（`QuickNoteKernelPreview`，`createLakeDocument(host, viewer, …)` + `IntersectionObserver`）。判据 = 解析器自己的 `unsupported` 节点，不另立清单。
  - **列表投影不带正文（DT-05）⇒ 首屏正文必须预热**：卡片首帧若拿不到正文只能画 `previewText` 纯文本（无标题/加粗），而正文靠 `IntersectionObserver` 懒读、回调必然晚于首帧 ⇒ 用户看到「闪一下」（261112 报「小记第一打开闪屏」）。判据单一来源 `core/quickNoteDetailPrewarm`（`quickNotePrewarmIds`，上限 = 一屏条数 8，**不要**按虚拟窗口 24 预热：单条正文实测可达 660KB）；`QuickNotesWorkspace.refreshItems` 在 `setItems` 前预热。护栏 `quickNoteDetailPrewarm.test.ts`。
- **小记写作卡工具条 = 用户指定七项**：日期·表情·图片·附件·待办·无序·分隔线；唯一来源 `QUICK_NOTE_TOOLBAR_ITEMS`（`lakeRuntime.ts`），顺序由 `quickNoteToolbar.test.ts` 卡住；字符串 id 必须内核有效（无效 id 被静默丢弃）；日期/表情/附件走自定义工具项类；**移动端不提供「展开」**。
- **小记写作卡 = 全屏编辑会话（261111 用户定稿）**：长按图标 capture 与正常新建**共用** `.mobile-qn-screen` 容器；写作时隐藏首页顶栏（退出恢复）；正文唯一滚动，标签行/动作行/dock 固定且键盘开合时始终可点；动作行底距 = dock 占位（bar + gap + 安全区）。改动前先跑设备 longtask 对比。
- **移动 capture 首帧预取内核 chunk（261111）**：`main.tsx` 用原生 `readLaunchUrlHint()` 判定 `initialCapture` 后、`createRoot` 之前 `void loadQuickNoteComposer()`——与首帧渲染并发起跑；只省 chunk 等待；内核首次实例化 0.3–0.9s 仍是地板。
- **移动端列表图片 = 资产服务离散缩略**：小记列表卡/标签详情列表内嵌图统一 `?w=1024`（与封面同档；Android 用 inSampleSize 避免原图/双份解码）；`<img>` 带 width/height 比例盒（`src/lib/imageBox.ts` 单一来源）+ `decoding=async`；**封面已展示的首图不在预览里重复**（`QuickNotePreview.hiddenMediaNames`）。
- **内核内图片 = 显示缩略（261111；移动端写作卡 + **移动端文档编辑器**）**：内核 image 插件**未文档化** `onBeforeRenderImage` 只改显示 URL；只对**卡片已带正数 original 尺寸**的图加 `?w=1024`（档位单一来源 `core/quickNoteImageThumb.MOBILE_IMAGE_THUMB_WIDTH`，allowlist = `imageThumbAllowFiles`），缺 original 的历史卡一律原图——否则内核会把 1024 当原尺寸补写模型（LAKEX-CONTRACT §5.51/§5.52）。**会话内新插入图片**由 `editor/imageThumbUploadTracker` 放行：仅在正文里恰好一张「上传中且已有正数 origin」的卡时即时确认（实测 file/base64 在上传 resolve 前内核已写真实 origin），并发/异常退避重试，**绝不凭请求类型乐观放行**。双击预览走 LakeEditor 的正文 resolver（大图取原图）。桌面编辑器不传 = 零变化（Retina 清晰度优先）。
- **图片预览画廊 = 正文全量，不是 DOM（261112）**：`attachImagePreviewClick(host, resolveImages)` 的列表**必须来自正文**（`extractImagesFromContent`，文档顺序、不去重）；虚拟渲染/卡片懒加载下 DOM 只有视口内几张。**两个宿主各自要传 resolver**：桌面 `EditorTab`（自己 createLakeDocument，双击时现场 `getDocument("text/lake")`）与共享 `LakeEditor`（`latestDocumentRef`）。触发语义（261112 用户定稿「点击看图片、双击编辑」）：桌面 = **双击**（单击留给选中/改尺寸）；移动端 = **单击预览、双击编辑**（`{ tap: true }`；判据必须挂 **pointerdown + 300ms 时间窗 + 位置差 ≤28px**，不能挂 click/不能比 DOM 元素 —— WebView click 延迟 ~150ms、两击间隔实测 251ms、内核点按后还会重渲染图片卡；移动 >12px 或滚动即取消），覆盖小记卡片封面/预览、标签详情、文档（阅读+编辑）、小记写作卡（独立内核实例）。护栏 `imagePreviewAttach.render.test.tsx`；历史护栏读的是 `LakeEditor.tsx`，漏了 `EditorTab` ⇒ 别再只测一个宿主。
- **语雀书签卡 = 保留卡片 + 工具条（261114 定稿）**：① 粘贴预处理 `clipboardHtml.normalizeYuqueClipboardCards`（挂在 `upgradePastedHtml`，桌面 EditorTab / 移动 LakeEditor 共用）把可确定的 `bookmarkInline` 改名为内核 INode 读取器支持的 `yuqueInline`，且 `lakeRuntime` 的 `bookmark.recognizeYuque: true` 不能删；② **不再**把粘贴的 bookmark 卡降级成链接（撤销 126e906f；`kernelBookmarkDegrade.ts` 只留热键兜底）；③ 卡工具条 = vendor 包装层的 `BookmarkToolbar`（内核本版无原生卡工具条），必须由 `EditorTab` 与 `LakeEditor` **各自挂载**，删挂载就又变「没有菜单的死卡」；④ vendor 里 `Gh`/`Gv` 的 INode `read` 是本地补丁（见 `vendor/lakex-doc-react/LOCAL-CHANGES.md`），重转内核后 `bookmarkCardToolbar.test.ts` 会红提醒重放。契约 `docs/LAKEX-CONTRACT.md` §5.54。
- **复制/剪切 = `editor/selectionClipboard`（261111）**：LakeEditor / 移动文档 / 小记写作卡共用 copy/cut 接管，**只在选区含 `<img>` 时接管**（纯文字/表格/画板选区交回内核，保留 `ne-clipboard` 卡片语义）；`clipboardHtml.normalizeImage` 对本地资产**先同步取原图**（`?base64=1`，取前去掉显示用 `w`/`date`、保留 `token`），移动端 XHR 失败才退回 canvas（blob 预览仍 canvas）。两端资产服务都必须实现 `?base64=1`（原文件 data URL；webp/avif 转 PNG，Android 上限 24MP）。**唯一例外 = 桌面 `EditorTab` 独立 copy/cut 管线**（全量接管=外发口径，用户裁决 261125 保留；别再提合并）；两套 cut 删除同走 `deleteSelectionKernelFirst`（内核优先、DOM 兜底；260917 禁只用 DOM delete，护栏 `selectionClipboard`/`editorCut` 测试）。
- **卡片内含可交互子控件时不做整卡 `:active` 缩放（261111）**：小记卡 `.qn-card:active{scale(.99)}` 会被卡内勾选框的按下连带触发（按下缩/回弹 = 整卡抖一下）⇒ 已删；与桌面 `eb526bf7` 同口径。新增卡片若含 checkbox/⋯ 等控件，不要用整卡缩放做按压反馈。
- **内核浮层 portal 到 `body`**（`.ne-overlay-container`）⇒ 移动端覆盖内核浮层必须用 body 级选择器（入口已加 `body.lake-mobile`）。
- **移动端 Lake 输入面 = 底部 dock，没有第二条路**：移动端编辑态内核工具栏整条不存在（`showToolbar:false` ⇒ `disabledPlugins: [save, toolbar]`）、块手柄/选区浮栏不挂载、`/` 斜杠面板不可用 ⇒ **能输入什么只取决于 dock 接线了什么**（桌面有、dock 没接的，移动端能显示不能输入）。新增输入能力一律走 dock。**平板同样只走 dock**：曾试「expanded 改内核固定工具栏」被整体回退，平板只保留外壳层宽/侧栏差异（`src/mobile/pad/`，见 `docs/PAD-ADAPTATION.md`）。**收面板→键盘（restore 档）必须让面板内容保持到被键盘盖住**（`closingHold`），否则用户报「闪烁」。
- **移动端正文 = 文件**：正文/小记/历史/草稿落 App 私有 Data（路径单一来源 `src/core/noteBodyPaths.ts`，原生 `BodyStorePlugin` 原子写）；**SQLite 只存元数据/hash/同步账本/派生 text_cache+FTS**。旧库 `notes.content` 升级时**整库重置一次**（§3#7），**不要**写兼容读取；浏览器预览的正文在内存。
- **移动端 SQLite schema = 版本门 + 批量 DDL**：`applyMobileSchema` 先读 `PRAGMA user_version`（`MOBILE_SCHEMA_VERSION`），已到就整段跳过；首次 DDL 拆两批走 `executeSet`（底表 / 条件语句）。**改表/索引必须 +1 版本号**；新增只加到 `baseSchemaStatements` 或 `collectSchemaStatements`，**不要再回到逐条 `db.exec`**（原生端一条 = 一次桥往返）。
- **移动端有自己的设计与样式层**（`src/mobile/**`，`mb-*`）：**不引桌面样式层**，两端 UI 不共享。
- **图片上传必须可恢复（261114，正式数据【IO】现场）**：文档编辑器（`EditorTab`）的 image 插件用自实现 `createUploadTask`（`features/editor/imageUploadTask.ts`）+ 持久日志（`uploadJournal`，taskId→原 URL/资产结果）；`EditorTab` 挂载时 `repairUploadCards` 按 taskId 回填正文、`resumePendingDocumentImageUploads` 重下 pending、订阅日志晚到结果触发一次重建。三个红线：① **必须显式 `createUploadPromise: undefined`**——vendor 默认配置带直通 URL 的桩且优先级更高，否则远程图变「src=原 URL/size 0/done」假成功卡、根本不下载；② 任务对象必须实现 WY 同款接口（`on/off`、`isError` 等，缺一个 render 直接 assert/TypeError）；③ 交互式远程图下载预算收窄为 15s×2 且渲染层不再叠重试（内核卡片在编辑器重建时有 ~3s virtual timeout，原 3×30s+2 重试只会制造 orphan）。契约/实测 `docs/LAKEX-CONTRACT.md` §5.53。
- **图片批量下载 = 自管预取池 + 主进程多地址故障转移（261114）**：内核 upload thread 并发**固定 5**（`lakex.js` 111252，改不了）⇒ 粘贴 N 张的墙钟是 `ceil(N/5)×单张`。所以文档编辑器的 URL 图在 `createUploadTask` **构造时**就进 `imageUploadTask` 自管预取池（8 并发、同 note 同 URL 去重），内核 5 槽位只管「卡片何时翻成功」。主进程 `electron/httpFetcher.ts`：同域名多地址逐个试（单地址 6s、最多 3 个、记住上次成功地址 5min、坏地址即忘）+ keepAlive Agent（8/站点）+ 浏览器 Accept 头；`resourceRepository` 不再把图片 URL 当 Referer，响应 `text/html`（防盗链/登录墙）直接给可读错误、**不落盘**（别把 HTML 当图片写坏资产）。**不要**把这处并发当成 S3 传输域（§3#13 仍是 12 上限）；改并发/预算必须重跑隔离实例的 33 图/10MB 粘贴基线（HANDOFF §0 261114 提速批）。
- **图片下载的失败预算与移动端原生通道（261114 二/三批）**：① 交互式图片下载 = 主进程 15s×3（多地址故障转移在内），失败后由 `uploadJournal.attempts` 记账、按 3s/10s/30s/2min/10min 后台补拉，预算 `MAX_UPLOAD_AUTO_RETRIES=5`；打开文档时 pending + 可重试失败都恢复；点内核失败图卡（`ne-image-error`）立即重试；**4xx 永久失败不空转**（`isRetryableStatus`：403/408/425/429/5xx）。② 移动端远程图**必须走原生直下**（`AssetSync.downloadRemoteAsset` → `window.lakeNative.downloadRemoteAsset(url, noteId, limits)`）：原生落盘、字节不过 WebView 桥；**不要**再用 CapacitorHttp/fetch 把整张图 base64 过桥（已删）。③ **不要引入 HTTP/2**：实测批量图 h2 单连接默认窗口比 h1 keepAlive 慢 7–20×，调大窗口仍慢 1.3–4.2×，握手节省被单 TCP 拥塞窗口吃掉（证据 /tmp/lakex-perf/h2bench/report.md）。
- **桌面内核加载边界**：桌面入口**不得静态 import** `features/editor/lakeRuntime`；内核只经**既有 React.lazy 边界**进入（例如 `EditorTab` / `TrashPanel(embed)` / `NoteInfoDialog` / `HistoryPanel` / `QuickNoteEditor` / AI 写作答案 viewer 等），**完整清单以 `src/features/editor/desktopKernelLazy.test.ts` 为准**（本文不再枚举条数）+ `kernelPrefetch.ts`（**立即 / 首帧后 500ms 空闲 / 意图**三条触发）。护栏 `desktopKernelLazy.test.ts`、`check-arch` 桌面首屏 600KB、`check-bundle` app-js 300KB。新增内核消费者 = 新增 lazy 边界并登记测试。
- **桌面启动只恢复上次标签；没有可恢复标签就保持空态**（261114 用户裁决：不再用 `lastOpenedNoteId`/最近文档硬开；恢复候选只收活跃文档，回收站/已 purge/父节点不存在/日记条目都不恢复）⇒ 恢复标签时首篇 EditorTab 的 lazy import 在挂载瞬间就发起，**预取最多抢几十 ms**；prod 首篇 fallback ≈ 内核 chunk 下载+parse 就是地板。**不要把预取提前到 App 模块求值**。
- **桌面编辑器 fallback = 同构轻骨架**（`features/editor/EditorLoadingSkeleton`）：`role=status` + `aria-busy` + 视觉隐藏文案（`.a11y-visually-hidden`）；纯静态无动画、**不写死高度**；样式在 `app/editor.css`。
- **平板外壳 = 判据 store + 外壳 reducer**：`pad/formFactor.ts` 是单一 store（`useSyncExternalStore`，`installFormFactor` 唯一 listener、幂等，写 `html[data-form-factor]`，**不要再加 body 类名/第二份 resize 监听**）；判据 = 窗口宽 + 高（`expandedMinHeight=560`，键盘不翻形态）。侧栏 = `notebook/shellModel.ts` 纯 reducer（每侧 closed/floating/pinned）：**开合/固定/收起/手势/Esc 一律 dispatch**。两侧栏常驻 DOM；平板几何**只在 `pad/pad.css`**。
- **手写板两端共享样式 = 副本 + 类名集合护栏**：`src/mobile/ink/inkPad.shared.css` 是桌面副本的独立拷贝，类名集合由 `inkSharedCssParity.test.ts` 钉死；**给共享文件加规则必须同步移动端副本**。瞬时动作结果走 `onTransientMessage`（移动 toast / 桌面板内横幅），常驻状态才用板内横幅。
- **手写板页面导航 = 单一入口左侧悬浮覆盖面板**：底栏只有 `◀ 第 n/N 页 ▶ ＋ ▦页面 ▮页签`；`页面` 打开 `InkPagesPanel`（左侧悬浮、不移动画布、不可固定）；缩略图视图（2 列 + 长按拖拽 / 删除 / 新建页）、大纲视图（列表 / 筛选 / 摘要 / 查找）；**页签编辑 = 底栏独立 `InkPageTabButton`**，表单本体 `InkPageTabForm` 两端共享（桌面弹层 / 移动 Sheet）；移动端入口在顶部悬浮导航。
- **手写板正文格式 = inkDoc v4（261104；v3 读兼容）**：**读 1|2|3|4 写 4**（点编码扁平 + 定点 0.01）；`activePageId` 是设备本地视图（**不许写回正文**）；`sourcePdf` 只留 `{name,pageCount}`、页级 `pdf` 只留 `{page}`；坏页可丢但必须计数+告警。v4 新增页签 `page.note`（字段存在即页签，空串 = 纯标记）/ 页内贴图 / 页内文字块，三者都进导出与全文搜索；**S3 协议不需要动**；旧端读到 v4 进只读保护 ⇒ 改格式必须「新端写新版、旧端只读」并同步 `docs/INK-PAD.md`；落笔/翻页**不得**整篇序列化。
- **目录节点图标与文内表情输入解耦**：两端各自实现选择器与图形，只共享 `src/lib/nodeIcons.ts` 的编解码与表情数据；**默认资源页唯一判据 `nodeIconPickerMode(nodeType)`**（笔记本/分组→图标，文档类型→表情）；移动端节点选择器不得 import 输入态 `EmojiPanel` 或用其 `mb-emoji-*`；图标值仍为 ≤16 字符短串。
- **移动端「文档内查找」= 自研**：内核查找面板只随工具栏 `search` descriptor 挂载，而移动端关掉了工具栏 ⇒ 实现 = `src/mobile/editor/MobileFindBar.tsx`（DOM 文本扫描 + CSS Custom Highlight API + `n/m`），入口 = 工作区顶栏右上角。**桌面不加入口**（内核 ⌘F 已够）。实测见 `docs/LAKEX-CONTRACT.md` §5.39–5.41。
- **空间关闭 = 隐藏一级入口（261114 用户点单：仅日记 / AI 写作可关）**：知识库 / 小记 / 标签**固定显示、不提供关闭**；关闭**不删数据**（日记正文、AI 会话、默认空间落点全保留），也**不阻断内部跳转**（全局搜索打开一篇日记仍可进日记空间看它）—— 只隐藏四处入口：桌面空间菜单、⌘4/⌘5（AI 写作 / 日记）、默认空间选项、移动端底部 Dock + 分页页。判据单一来源 = `core/hiddenSpaces`（纯函数）+ `lib/hiddenSpacesStore`（**设备本地键：不进 S3、两端互不传播**，在手机上关掉不会影响桌面，反之亦然）；两端各自的 `spaceVisibility` 只放 id/键（桌面 `lakex-local-notes-v3.hidden-spaces` / 移动 `lakex-local-notes-mobile.hidden-spaces`）。**当前所在空间被关闭 ⇒ 回落知识库/小记**；默认空间被关闭 ⇒ 落点回默认。移动端 Dock/分页器一律按**可见 tab**（`HOME_TABS` 子集）渲染，不要再写死 5 格；桌面菜单/快捷键/启动落点也不要再各自判一遍。护栏 `core/hiddenSpaces.test.ts` / `desktop/spaceVisibility.test.ts` / `desktop/hiddenSpacesWiring.test.ts` / `mobile/settings/spaceVisibility.test.ts` / `mobile/home/tabPager.test.ts`。
- **画板自定义素材 = 桌面数据目录 `materials/` 文件夹（261114 用户点单）**：每个素材一个 `.board.json`（画板文档正文 + `material` 元数据）；面板可「打开素材文件夹」，用户自行拷贝/放置画板文档，下次打开面板自动列出；保存/删除 = 直接写/删文件。**设备本地、不进 S3**（移动端暂用 localStorage 兜底，Android 无「打开文件夹」语义）；素材里的图片仍是 data URL，插入画板并保存后才进该画板 `note-assets`。端口 = vendor `MaterialLibraryStorage`；IPC 单通道 `board_materials`；护栏 `core/boardMaterialFile.test.ts` / `electron/boardMaterials.test.ts` / `features/board/boardMaterialFolder.test.ts` / `ipcChannelParity` 计数 188。
- **移动端入口分工（用户逐条定稿，别再搬回去）**：首页 = **底部五格 Dock（知识库·小记·标签·AI·日记）+ 中央悬浮＋**（261110 改版；五格 = 五个一级空间，`HOME_TABS` 单一来源；顶栏 = 设置 | 空间标题 | 排序/视图 + 搜索 + 云同步（恒可见、最右）；＋ 短按新建面板、长按 260ms+上滑速记（`ui/createPress.ts`）；AI = 第 4 格分页内嵌；写作/多选态隐藏 Dock 与＋）。工作区胶囊 = 文档树 · 标签页 · 大纲 · 切换笔记本；**平板与手机同一套胶囊**，只多「更宽 + 树/大纲默认悬浮可固定」；胶囊在 Lake 编辑态常显并抬到 dock 上方，但可被覆盖（键盘弹起 ⇒ `capsuleHidden` 隐藏；dock 二级面板层序盖住，胶囊 z=2 < dock z=4）；**面板 open/closing 阶段胶囊可见性冻结**（`capsuleVisibility.ts` + `dockPanelPhase.ts`），编辑态胶囊过渡 = none；表格/多维表/画板/手写板编辑态仍隐藏；横向手势拉侧栏只对文档开放；工作区菜单不放搜索/设置；目录抽屉 = 笔记本行（只图标 + ＋）+ 每行 `[⋮][＋]`（行 ⋮ 不含新建）；笔记本编辑入口 = 首页「知识库」长按卡片；**长按唯一实现 = `ui/useLongPress.ts`**（别再写第二份计时器）。
- **发版 / 版本号单一来源 = `package.json`**：发版只 `npm version patch --no-git-tag-version` + 提交 + **注解 tag `vX.Y.Z`** 并推 tag；**不要手改** `android/app/build.gradle` 版本（从根 package.json 派生：versionName = 语义版本，versionCode = 1000 + major×10000 + minor×100 + patch，**只增不减**）；已发 tag 不可移动。
- **更新中心**：只做稳定版、**不做静默安装**；清单/比较以 `src/core/update/updateManifest.ts` 为准；自动检查/下载默认开（Android 自动下载仅 Wi-Fi）；下载校验 sha256，Android 另验证书 SHA-256；规格/发布说明单一来源 = `docs/UPDATE-CENTER.md` + `docs/RELEASE-NOTES.md`。

## 5. 数据路径与安全

| 项 | 路径 |
| --- | --- |
| 开发数据 | `~/Library/Application Support/lakex-local-notes-dev`（可重建） |
| 正式数据 | `~/Library/Application Support/lakex-local-notes`（**禁止触碰**） |
| B 端开发数据 | `$TMPDIR/lake-device-b` |
| 日志 | 上面两个目录下的 `logs/lakex-local-notes.log` |
| 只读检查 DB | `workspace-default/metadata.sqlite3`（小记 `workspace-default/quick-notes/metadata.sqlite3`） |

- **密钥一律自管理（261204 用户裁决：不进系统钥匙串/Keystore）**：桌面 = `machine.key`+SecretCipher（`enc:v2:`）；移动 = SecretBox 应用私有密钥文件 + AES-GCM 密文落私有 SharedPreferences。`enc:v1:` 旧钥匙串/Keystore 存量**按未配置读出、不写迁移代码**（§3#7，重填即转 v2，零钥匙串访问）。两端都**不落 WebView 存储**；`localStorageSecretStore` 只是 web/vitest 后端。

## 6. 关键命令

```bash
export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"
cd "$(git rev-parse --show-toplevel)"    # 仓库根（在各 clone 里直接跑即可）
npm run setup:remotes    # 首次/新 clone：配 Gitee+GitHub 双推
npm run setup:lakex      # 首次/新 clone：恢复闭源内核（缺归档会报错并给指引）
npx tsc --noEmit && npx vitest run && git diff --check   # 日常门禁（31–36s）
npx vite build && npx vite build -c vite.mobile.config.ts # 两条构建
node scripts/ui-metrics.mjs && npm run check:core && npm run check:mobileui && npm run check:bundle
bash scripts/clean-dev-artifacts.sh   # 清可重建垃圾；默认 dry-run，--apply 才删
npm run check:windowsweep             # 动形态/外壳/胶囊/侧栏时跑（窗口矩阵）
# 设备/视觉门禁只在动了那一层时跑，优先只跑受影响态/屏（口径见 §3#21）
# 起 Electron：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --disable-gpu --remote-debugging-port=9222 .
# 移动端构建/安装/CDP/点按口径 = docs/MOBILE-OPS.md
node scripts/s3-ls.mjs --count | --note <id> | --prefix <prefix>   # 云端对象查看
# dev 控制台：window.__cssLayerProbe() 取未分层 CSS 命中（空数组 = 干净）
# 日志：docs/LOGGING.md；现场排障 LAKE_LOG_LEVEL=debug、LAKE_LOG_CONSOLE=1
```

## 7. 踩坑记录

### 环境 / 进程
1. vite dev server 会被会话回收 ⇒ 必须长驻 tty；单实例锁按 userData 隔离。**本地端口按构建形态固定分开**（261118 定稿）：资源服务 packaged 19876 / dev 19877（`LAKE_ASSET_PORT` 优先）、Web 客户端 packaged 19880 / dev 19881（`LAKE_WEB_PORT` 优先）；**不做自动回退**，占用时明确报错（同形态双开即报）；主进程内一律用 `currentAssetServerPort()`（启动时解析一次的固定值），**不要再用常量**；不再传 `--lake-asset-port`（preload 从 env 读）。
2. **杀 Electron 只按唯一 CDP 端口定位**（`pgrep -f "remote-debugging-port=92xx"`）；`pkill -f Electron` / `killall` 会误伤 SiYuan/VSCode，**也会打断 DSH 宿主自己**。
3. **在 DSH 里起本仓 Electron 必须 `env -u ELECTRON_RUN_AS_NODE`**（宿主注入 `ELECTRON_RUN_AS_NODE=1`，否则以纯 Node 启动报 `bad option: --disable-gpu`）；改本仓代码不影响 DSH，但**别动 DSH 安装目录**。同理本机 `git` 要用 `/usr/bin/git`（`/usr/local/bin/git` 是坏的）；patch-package 重建补丁必须 `PATH=/usr/bin:$PATH`。

### 同步 / 数据 / 构建
4. 同步完成必须广播 `sync-progress`（否则 tab/状态栏/小记不刷新）；`markSynced` 要同时改 `tree_nodes.sync_state`。
5. `contentCache` 会让冲突后 tab 不刷新 ⇒ `reloadKey` 变化先清缓存。
6. IPC 三处同步改：`electron/main.ts`(handle) + `preload.cjs`(invoke) + `src/lib/native.ts`(类型+封装)。
7. 同步函数里别用内层 `const remote = …` 遮住外层 `remote`（ObjectStore）⇒ `remote.put is not a function`。
8. **`ObjectStore.test()` 必须用 ListObjectsV2**（七牛 HeadBucket 对存在的桶也 404）；endpoint/region/bucket 以设置页为准（本文不抄账号配置）。
9. 主进程 external **从 dependencies 派生**（别硬编码）；better-sqlite3 是 Electron ABI（系统 Node 跑不了）；vitest 下 electron-log 要静音。
10. 打包：electron-builder 弱网会整批失败 ⇒ 换 `ELECTRON_MIRROR=https://registry.npmmirror.com/-/binary/electron/`；打包版默认写**正式数据目录** ⇒ 自测必须覆盖 `LAKE_USER_DATA`。
11. e2e 里「非 http(s) 页面」不要写死 `file:`（打包版是 `lakexlocalnotes://app`）。
12. `KeyedAsyncQueue` **无重入** ⇒ 同域嵌套会永久挂起（按 I3 自查）。
12b. **退出闸只拦「还能保存」的脏标签，否则永远退不出**（261114 现场）：`useDesktopLifecycle` 的 `beforeunload` 旧实现只要看到脏标签就 `preventDefault`（等保存落盘），而回收站/已 purge 的文档保存会被主进程守卫拦死、其它保存失败（磁盘满/NotFound）也一样 ⇒ 脏标记永不清除、⌘Q/关窗/关机全被拦、窗口还被判 unresponsive。判据单一来源 = `core/unloadGuard.blockingDirtyTabs`：`dirty && !deleted && !isSaveFailed(noteId)`；`isSaveFailed` = `useSavePipeline` 的 `failedSavesRef`（只记真正 catch 的保存失败；外部改动冲突=等用户决策，仍阻塞退出）（用户 261114 裁决：保存已被拒绝时允许丢弃未保存内容正常退出）。gone 标记时同时 `dirty:false`（`useSyncProgress`/`App.handleBlockedSave`/`useTabLifecycle`）；本机 purge 后按 `getNoteDigest` 收掉已打开标签（`App.handleTrashChanged`）。

### 移动端
13. **移动端改动要过设备装置**：`check:mobilesnap`（10 态）+ `drive.mjs 9336 mobile-walkthrough.mjs`；**验收一律设备级截图**；keep-alive 隐藏视图仍在 DOM ⇒ 导航必须带命中测试。
14. 快照门禁**依赖设备里的数据**（随手记一条小记就会假红）⇒ 只在**专用 AVD `lake_gate`**（CDP 9336）+ 固定夹具（`scripts/mobile-audit/gate-fixture.mjs`）跑；**重灌夹具或建过数据 ⇒ 先重烤基线**。
15. **移动端懒加载入口若会挂内核，必须自带内核样式**（`@dlient/lakex-doc-react/style.css`；护栏 `kernelStyleBootstrap.test.ts`）。⚠️ **桌面禁止照抄**（261021 事故）：桌面样式全在 `@layer` 里，JS import 的 CSS 无法分层 ⇒ 懒 chunk 再 import 内核 CSS 会把 antd base 以未分层身份塞进来。桌面入口用 `@import ... layer(legacy)` 引入；护栏 `cssLayers.test.ts` + `audit-vendor-css.mjs`（挂 `check:bundle`）。
16. **内核「+」插入面板在手机上要夹进视口并归位**（面板 ~1294px、内核可能翻到 caret 上方）：`max-height`+`overflow-y:auto`+改锚点（内核写行内样式，只能 `!important`），落点 `src/mobile/mobile.css`（`body.lake-mobile`）。
17. **程序化 focus 不弹软键盘**（无用户手势时）：`ShowKeyboardPlugin` + `native/nativeKeyboard.ts`；只有无手势入口（快捷 capture / 系统分享）传 `raiseKeyboard`，聚焦后 300ms 请原生弹一次。判据：**innerHeight 收缩 >200px = 键盘弹起**（取样前必须无键盘态）。
18. **重依赖（内核/usheet/画板）不许进入口静态图**：一旦静态 import，入口挂 40+ 条 `modulepreload`，冷启动先拉解析才画首页。**后台工作排到首屏之后**：冷启动同步 = 就绪后第一段空闲；内核预热 = 就绪 4s 后（`requestIdleCallback` 的 timeout 只是上限）。判据探针 `boot-timeline.mjs`。
19. **设备级点按优先 CDP `Input.dispatch*`**（261123 复核 input tap 可用，仍以当前设备实测为准）：坐标取 `getBoundingClientRect()`（CSS px）；手势用 `Input.dispatchTouchEvent`（鼠标事件验不出 pointer 长按）。
20. **容器级手势别用 `setPointerCapture`**：捕获会把 mousedown/up 与合成 click 目标重定向 ⇒ 子按钮 `onClick` 全失效。改挂 **window** 的 move/up/cancel 并在抬手/卸载时摘掉；长按过的那次**吞掉随后的 click**。

### 壳层 / 渲染
- **JS import 的 CSS 一定未分层**：设计系统靠 `@layer` 取胜，但未分层普通声明压过所有分层声明（与特异性无关）。三层防线：① 构建兜底 `scripts/vendorCssLayer.ts`（自动包进 `@layer vendor`，内核 CSS 例外保持入口 `layer(legacy)`）；② dev 探针 `src/lib/cssLayerProbe.ts`（`window.__cssLayerProbe()`）；③ 产物审计 `audit-vendor-css.mjs` + 源码 `cssLayers.test.ts`。组件/懒 chunk 只 import 自己作用域 CSS，内部不得出现裸标签选择器。判据实现单一来源 = `src/lib/cssLayerScan.ts`。
- **`transform` / `will-change: transform` 的祖先会把 `position: fixed` 的包含块改成它自己**：路由转场层常驻 transform ⇒ 编辑 dock 按 layer 盒贴底、面板展开停在键盘上方。**转场播完必须撤掉 transform + will-change**（`is-settled`）；新增会位移的壳层先确认没有依赖视口的 fixed 子元素。
- **键盘（adjustResize）态不要写 `--mb-app-h`**：值与 `innerHeight` 相同 ⇒ `100%` 等价，写字面量等于每帧全页重排（键盘动画十几轮）；只写与视口不同的值（面板 / edge-to-edge），卸载/退出编辑时清一次，resize 事件按帧合并（`useKeyboard`）。261111 实测：写作态长任务 775→72ms。
- **移动端性能基线脚本**（`scripts/mobile-audit/perf-baseline.mjs` / `npm run check:perfmobile`，本地跑不进 CI）：冷启动 / capture / 写作卡 / 键盘 / 文档打开；基线 `.css-audit/perf/mobile-perf.json` **绑定设备+构建+视口**，换 AVD / 重灌夹具 / 装新包必须 `--record` 重烤且同设备同构建（数值受装置负载影响）。

### 装置 / 探针
21. **写进引号字符串的正则，反斜杠会被 JS 吃掉 ⇒ 探针静默失效**（曾静默 3 个月）：一律写**双反斜杠**，改完**必须用已知会命中的样本自证**（不能只看跑通了、结果是 0）。
22. **探针「看不见」比「报错」危险**：只扫组件族选择器 + 只读元素自身 opacity 会漏 ⇒ 扫**全仓自有文字** + **祖先连乘的有效透明度**，排除 1×1 sr-only / 内核 `.ne-*` / 第三方（univer/drawnix）。
23. **收/放输入法不许遍历所有 contenteditable 逐个 blur/focus**（261104 用户报「光标漂移」）：只处理**当前聚焦宿主**（放回时取顶层宿主），`inputmode` 仍写全部；blur/focus 前后保存/恢复 DOM range 与滚动容器 `scrollTop`（`useEditSurface.applyImeSuppression`）。dock 按钮 `onMouseDown` 先 `snapshotSelection()`；inline 命令后选区失效用 `repairSelection` 补一次。
24. **CDP 验收里 stub 过的 `input[type=file].click` 必须重启 App 再交还用户**（261104 现场事故）：桩不随脚本退出还原，用户随后点「贴图/背景图片」会直接插入测试图。收尾 = `am force-stop` → `am start` → 重跑 `emu-cdp.sh`，并复核 `String(HTMLInputElement.prototype.click).includes("[native code]")` 为真。**同理：图面上做 CDP 点按会留下合成「点」笔迹**，交还前用整笔橡皮清掉。

## 8. 会话启动指引

1. 按 **README → docs/HANDOFF.md → AGENTS.md** 读；涉及编辑器/lakex 一律走 §2 的三级检索，**新观测回填 `docs/LAKEX-CONTRACT.md`**。
2. `git status` / `git log` / **`git worktree list`** 确认当前状态（曾漏看未记录的在途 worktree）；`vite.config.ts` 不应有改动（多端调试的 onstart 补丁用完必须还原）。
3. 需要用户确认产品语义时给出选项 + 推荐；**删除/恢复语义已定稿**（§3），不要重新争论。
4. 每批收尾：回写 HANDOFF §1 基线/计数 + §3 待办 + §0 抬头；并确认本文预算未超。
