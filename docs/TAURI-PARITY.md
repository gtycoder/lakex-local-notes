# Tauri 功能对等矩阵

## 总览

- 桌面 LakeNative：**208 / 208** 方法已在 Tauri adapter 中实现或明确占位。
- Rust 核心测试：113（core 108 + Tauri 5）。
- 桌面：macOS 可构建运行；Windows workflow 已全绿：TypeScript、Tauri gates、core tests、Tauri tests、debug exe 构建/上传（run 48847353405）；macOS 侧 `cargo xwin` 也已产出 56MB PE32+ exe。Windows 实机运行仍待验收。
- 生产桌面 UI 的 `src` 已无 Electron/Capacitor import（旧 `src/mobile` 仍留作历史代码，不参与 Tauri 构建）。
- Android：Tauri 单数包可构建运行，当前使用桌面 UI 过渡壳层。

## 已完成（桌面）

| 域 | 能力 |
| --- | --- |
| 文档 | 读取/保存/新建/重命名/移动/排序/编辑锁/缓存/属性/副本 |
| 目录 | 树、笔记本、分组、图标、拖拽排序、回收站、恢复、彻底删除 |
| 历史 | 快照、列表、预览、恢复、删除、保留策略、清理、上次清理 |
| 搜索 | FTS、中文分段、LIKE 回退、索引重建 |
| 小记 | 列表/详情/创建/更新/标签/排序/合并/图片附件 staging/软删/恢复/回收站 |
| 资产 | 上传、HTTP 服务、预览、列表、打开、定位、复制路径、复制图片、另存、重命名展示名、孤儿清理、跨文档复制、远程下载 |
| S3 | 读取、导入、完整发布、首次锁、目标探测、同步、内容 hash + 位置 + 编辑锁三方合并、删除传播、冲突、GC、配置迁移码 |
| 备份 | 整库备份、轮转、占用、整目录恢复、外部目录备份 |
| 便携包 | `.zip.lln` 导出/导入 |
| 导出 | Markdown/HTML/DOCX/CSV/XLSX/ZIP/SVG/PNG |
| 导入 | CSV/Markdown 选择器、本地图片读取 |
| AI | 供应商设置、加密 Key、SSE 对话、取消、测试、模型列表、写作会话 |
| 更新 | latest.json 检查、下载、忽略、打开、设置 |
| 运维 | 健康检查、日志、安全模式诊断、数据目录、恢复缺失正文/小记 |
| 标签 | 文档标签、小记标签、排序、合并 |
| 日记 | 按日期打开/创建、日记转小记 |
| 画板 | 素材库 |
| 手写板 | SVG 导出 |

## 明确占位或简化

| 项 | 状态 |
| --- | --- |
| 浏览器端 | 未实现，返回明确不支持 |
| 批量副本进度/取消 | 副本同步完成；进度事件与取消为空实现 |
| 回收站资产补拉 | 返回无警告/不跳过，未从云端补资产 |
| 手写板 SVG | 笔迹/文字/贴图；本机 `note-assets` 贴图与背景图均内嵌为 data URL；贴图保留旋转 |
| 日记 | 年/月分组惰性创建；未做冲突/日记专用清理 |
| 删除传播 | 文档与整棵目录；非空目录安全条件较保守 |
| S3 三方 | 内容 hash + 位置 + 编辑锁基线三方；两边都改时远端 LWW；协议无独立位置/锁时间戳 |
| PDF | 未支持 |
| bitable ZIP | CSV + 附件；未包含所有视图/字段类型 |
| XLSX | inlineStr 最小包；样式/公式/图片未导出 |
| 便携包 | 桌面文档快照；未做移动端快照布局 |

## 移动端

- 运行方式：Tauri Android 加载独立移动 UI（`src/apps/mobile`），不再加载桌面 `App`；能力缺口见 `docs/MOBILE-UI-GAPS.md`。
- 已有：全宽内容、目录抽屉、设置入口、状态栏避让、底部空间导航（知识/小记/标签/AI/日记/设置）；Android 返回键先收键盘，再关闭设置/抽屉/浮层，不再直接退出应用。
- 已用本机 Android 模拟器（`sdk_gphone64_arm64`，1080×2400）验证：冷启动、新建文档、输入、落盘、设置面板；修复了内核 toc-M 视口下正文 `margin-right:280px` 导致的窄条布局，以及设置面板自动弹键盘/左栏挤压/浮动按钮压层；目录抽屉被 `sidebar-collapsed` 的 opacity 隐藏、顶部被 tab 栏裁切；小记空间新建小记、列表卡片与壳层浮动按钮遮挡；标签空间因 app-shell 网格列宽为 0 导致空白，已改为手机单列；备份占用返回 `latestAt` 而前端读 `newestAt/warnings` 导致设置页崩溃，已适配；设置页在手机上改为横排分类 + 上下行布局，备份页实机打开正常；S3 设置页与同步服务配置弹窗在手机上可完整显示；本机 loopback S3 实测：首次上传 3 项并生成 index/pointer/objects；手工改写远端索引后再同步，downloaded=1，Android 正文与标题更新为远端值；远端删除会软删到回收站并写 cloud_deleted，供「云端已删除·仅本地」徽标使用；本地/远端同时改同一文档时记录 sync_conflicts（remote_wins）并创建历史快照，正文落远端版本；restoreSyncConflict 可从历史恢复本地版本并把冲突标为 restored；同步成功会清 active dirty，clean 文档被远端删除后实测 trashed_at + cloud_deleted=1；手机回收站单列展示「云端已删除（仅本地）」徽标；从回收站恢复该文档会回到原笔记本并写 restore_pending_at，cloud_deleted 清零；再次同步会重传该文档并清除 restore_pending_at，远端索引重新出现该条目；AI 写作在手机上改为上下布局，列表与关闭态提示均可读；日记空间改为目录在上、空态/正文在下，写今天按钮全宽可见；写今天会创建年/月分组与当天文档，正文文件落盘；当天文档可编辑，输入 `DiaryText` 后正文文件即时更新；日记转小记、小记转文档均实机通过，`quick_note_deleted.conversion_target_note_id` 与 `quick_note_conversions` 正确写入。整库备份、从数据库快照恢复、便携包导出/导入均实机通过；恢复会 quarantine 旧 metadata.sqlite3，重启后文档数恢复。
- 未做：完全独立的移动端页面结构、移动端 SQLite/文件系统桥、原生键盘/相机/分享/PDF 等插件。
- 旧 Capacitor/Electron 源码已从本分支删除；历史版本仍在 git/旧分支。

## 转正前建议

1. Windows：已添加 `.github/workflows/tauri-windows.yml`（workflow_dispatch + tauri-rust-v2 push），需在 GitHub Windows runner 实跑并做实机验收。
2. Android 真机验收设置、目录、编辑、备份。
3. 明确接受占位项或继续补移动端 UI。
4. CI 稳定后把 `tauri-rust-v2` 合并为主分支。
