# DATA-TABLE-CARD.md — 内联数据表卡（桌面编辑 / 移动只读）

> 261209 用户点单：正文里内联一张「数据表」（对标语雀云端数据表的表格/看板/画册），数据存卡值、随正文同步。
> 单一实现来源：`src/features/editor/dataTableCard*` + `src/core/dataTableCard/**`；本文只写契约，不写流水账。

## 1. 形态与入口

- 内核自定义块卡：`customBlock` + `customName="lake-data-table"`（画册/看板入口是同一组件的不同 `customName`，共用实现）。
- 插入面板/斜杠：`/table`、`/gallery`、`/kanban`（同一张卡，初始 `activeViewId` 不同）。
  三项**自成独立分组「数据视图」**（`group-datatable`，排在插入面板最末），不挂在「小工具」（261209 用户点单：别都堆在一个组里；261210 移到最末）。
- **插入哪个就是哪个**（261210 用户点单）：模板只建自己那一个视图；卡头页签 = `value.views` 里**真实存在的视图**，不再常驻表格/看板/画册三个类型按钮（此前点一下就新建视图）。新增视图只能从「＋ 新增视图」菜单里显式选类型（已有该类型置灰）。
- **画册默认两张卡有名字**（261210 用户点单）：画册模板 = 文本列 + 附件列（2 列）× 3 行，主字段预填「卡片 1/2/3」（可随意改）；表格 / 看板模板仍是空表结构。
- **卡头操作靠右**（261210 用户点单）：视图页签在左，筛选 / 排序 / 转为多维表收进右侧工具组（`margin-left:auto`、按钮间距 2px）。
- 视图：grid / kanban / gallery；kanban 按单选字段分组，gallery 封面 = 图片/附件字段第一张（`?w=` 缩略）。

## 2. 卡值（随正文落盘）

```ts
interface DataTableCardValue {
  version: 1; tableId: string; name: string;
  fields: BitableField[];   // 复用 core/bitable 类型；fields[0] = 主字段（不可删）
  records: BitableRecord[];
  views: BitableView[]; activeViewId: string;
}
```

- 内核会额外写 `$name` / `$htmlStr`；`$htmlStr` 约占卡值一半。
- 上限（单一来源 `DATA_TABLE_CAPS`）：**200 行 / 10 字段**（261210 用户裁决：字段从 20 压到 10；卡值字节与非空单元格不限制，`dataTableValueBytes` 只用于展示）。

- 触顶只拒绝增长；缩减/清理放行；触顶提示「转为多维表文档」（已支持一键转换）。
- 每次 `updateCardValue` 整份传值（顶层浅合并）；300ms 防抖；IME 组合期不落盘；失焦立即落盘。

## 3. 资产（图片 / 附件）

- 卡值只存引用 `{ filename, url, name, size, mime }`；字节走**宿主文档** `note-assets/<noteId>/`，上传走 `uploadResource(宿主 noteId)`。
- `filename` 必须是磁盘名（`parseLocalAssetUrl(url).filename`，不能直接用 `uploadResource` 返回的展示名）。
- 单文件 25 MiB；**每条记录的附件个数不设上限**（261210 用户裁决，取消 ≤6）；删除只删引用，文件由孤儿扫描/GC 回收。
- **跨文档粘贴**：卡检测到 ref 的 noteId ≠ 宿主时，调 `copy_note_assets` 复制到目标 note 并重写引用（同文档跳过；失败项丢弃并提示；见 `dataTableCard/assetCopyPlan.ts`）。
- **端口**：正文本机资产 URL 一律按规范端口 **19876** 落盘；载入时 `addAssetAccessToken` 映射到当前实例端口（含 percent-encoded 卡值），保存时 `stripAssetAccessToken` 写回 19876（见 `src/lib/assetPort.ts`）。

## 4. 撤销 / 焦点

- 内核撤销只重置模型卡值、**不会**把新 `cardValue` 重推给卡组件 ⇒ 卡订阅 `contentchange`，按 `ne-card` id 从 `getNodeById(cardId).attrs.value` 回读。
- 一次 300ms 提交 = 一个撤销事务；输入框内 ⌘Z 是内核死区，v1 口径 = 点卡外撤销。

## 4.5 视图筛选 / 排序

- 每个视图各自一套 `filters` / `filterOperator` / `sorts`（`BitableView` 字段），随卡值落盘；切视图互不影响。
- 求值单一入口 `viewData.visibleRecordsOf()`，三视图共用；语义复用 `core/bitable`：`evaluateFilterNode`、`filterOperatorsFor`、`applyViewToRecords`（含单选 optionOrder 稳定序）、`bitableFieldValue`。
- 卡内附件引用 `{filename,url}` 与多维表 `BitableAttachment` 形状不同：求值前只做 `file = filename` 投影，不写回卡值。
- 编辑态入口在 ViewBar（筛选/排序 + 计数角标），面板按需加载（`ViewRulePanels` lazy，避免把 bitableCells 拉进移动端入口 preload）；保存一次 `applyDraft`、受 caps 约束。
- 画册/看板编辑态点卡片打开**记录面板**（`RecordPanel`：文本/数字/单选/日期/附件；桌面贴右、移动底部 Sheet；不含每行正文）；阅读态仍只读/看图。
- 只读/移动端：应用当前视图的筛选/排序，不渲染编辑入口、不写卡值。

## 4.6 记录面板（画册 / 看板编辑态点卡片）

- 头部 = 上一条 / 下一条 + **记录标题**（主字段文本，空值「未命名记录」）+ 关闭；桌面右侧浮层（420 宽、无遮罩），移动端底部 Sheet。
- 桌面字段行 = 类型图标 + 字段名（左）+ 控件（右）；**主字段也是一个普通字段行**（标题只读展示）。
- **图片/附件字段直接复用多维表的 `AttachmentCell`**（261210 用户点单）：选文件 / 拖入 / 粘贴、空态「粘贴或拖拽至此」、
  chip hover 全名、点图预览（Lightbox 范围 = 本单元格）、「⤢」展开面板（拖拽排序 / 改名 / 下载 / 删除）。
  适配层 = `dataTableCard/RecordAttachmentField.tsx`（**懒加载**，不把 bitableCells 拖进内核 chunk）：
  卡值 `{filename,url,name,size,mime}` ↔ 多维表 `{file,name,size}` 只在这一层互转，写回时按 filename 保留 url/mime。
  混合字段的展示由 `AttachmentCell` 的 `mixedMedia` 提供：图片给缩略图、其它给类型图标，文件全收（不误用 imageOnly 的拒收）。
- 字段编辑仍走卡的 300ms 防抖 / caps / 一次撤销事务；关闭面板先 flush。移动端 Sheet 继续用卡内简易控件（不改移动端触控几何）。
- **字段编辑 = 多维表 FieldEditorModal**（261210 P0，桌面）：表头类型按钮 / 「＋ 字段」/ 记录面板「新增字段」都开同一个编辑器
  （名称 + 类型 + 选项；主字段锁文本、有数据禁改类型）；类型列表裁到卡的 5 种，compact 隐藏必填/默认值/格式/关联/AI。
  编辑器懒加载（dataTableCard/FieldEditorDialog.tsx），移动端暂仍用本卡的类型小菜单。
- **记录详情字段行 = 多维表 CellEditor**（261210 P1）：文本/数字/单选/日期与多维表同一套控件（文本展开、OptionPicker 可搜索新建、共享日历），
  图片/附件仍走 AttachmentCell 适配层；懒加载（RecordFields.tsx），移动端 Sheet 不变。
- **排序规则行 = 共享 SortRuleList**（261210 P1，features/bitable/SortRuleList.tsx）：多维表文档与卡共用字段下拉/方式/删除/添加；
  卡只保留「草稿 + 保存」外壳（多维表即时写文档）。
- **点外关闭必须放过面板自己的浮层**（261210 现场）：附件展开面板 / 日期选择 / 图片预览都是 body 层 portal，
  面板的 `mousedown` 外点判定要用 `isInsideOverlaySurface()`（`[data-context-menu]`）与 `dialog` 豁免；
  否则点「添加本地文件」会先关掉面板 ⇒ 系统文件框永远不弹（行内「+」不受影响，所以此前只在展开面板复现）。
- **表面风格 = 本卡**：面板 / 附件展开浮层都走 `--lake-*` 中性面（0.5px 边、白底、`--lake-radius-*`、胶囊按钮的 hover 才是 `--lake-bg-hover`），
  不沿用多维表抽屉的灰标题条 / 浅蓝 body（`popoverClassName="lake-data-table__attach-expand"` 只作用于数据表卡）。

## 5. 移动端

- `body.lake-mobile` ⇒ **强制只读**（不挂编辑 hooks、不写卡值、不调上传/复制）；ViewBar 可切视图，但只改组件本地 state。
- 窄屏：表格横滚 + sticky 表头 + 50vh 卡内滚动；看板 240px 横滚列；画册 2 列 4:3。
- 移动端 dock「＋ → 数据表」可插入（内核 `insertCard("customBlock", …)`，轻量 init，不引卡 UI）；小记写作卡共用 dock，也会出现该项。
- 移动端编辑态可改单元格/加行加字段/字段菜单/附件；阅读态严格只读；筛选/排序/转多维表不在移动端渲染。

## 6. 尚未实现（待办）

跨重挂载的粘贴复制去重、卡 UI 按需加载（把移动端入口 modulepreload 收回 12）、平板/横屏设备验收。
**能力扩展方向**（字段编辑器/记录详情/视图复用多维表）见 `docs/INLINE-BITABLE-CAPABILITY.md`；P0 = 卡复用 `FieldEditorModal`（新增字段可命名），待裁决后实施。

## 7. 关键文件

- `src/core/dataTableCard/{value,ops}.ts`（纯模型，单测）
- `src/features/editor/dataTableCard.tsx`（卡组件/注册/插入项）+ `dataTableCard/{GridView,KanbanView,GalleryView,ViewBar,cells}.tsx`
- `src/features/editor/dataTableAssets.ts`（上传）、`dataTableAssetCopy.ts` + `electron/dataTableAssetCopy.ts`（跨文档复制）
- `src/lib/assetPort.ts`（端口规范/归一）
