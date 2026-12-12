# Tauri 迁移交付说明

## 应用

- productName：`LakexLocalNote`
- identifier：`com.lakexlocalnote.tauri`
- version：`0.1.0`
- Android versionCode：`1`
- 数据根：`lakex-local-notes-tauri` / `lakex-local-notes-tauri-dev`
- 新应用身份，不与旧 App 数据/包名/密钥兼容。

## 架构

- 桌面：Tauri 2 + Rust（`src-tauri`），WebView 渲染 React UI。
- Android：Tauri 2 Android，独立移动 UI（`src/apps/mobile`），共享 Rust/core/native；缺口见 `docs/MOBILE-UI-GAPS.md`。
- 业务核心：`crates/lakex-core`，不依赖 Tauri。
- 前端到原生的唯一通道：`src/lib/tauri/install.ts`；生产 `src` 不得 import Electron/Capacitor。
- 旧 `electron/`、`src/mobile`、`android/` 已从本分支删除；Electron/Capacitor 依赖已从 package.json/lock 移除。旧分支完全不受影响，需要历史代码可从 git 历史/标签取。

## 已验证

- macOS `.app` 构建与运行。
- Windows：
  - GitHub Actions `Tauri Windows` 全绿（run 48922854159：TypeScript、Tauri gates、core tests、Tauri tests、debug exe、artifact）。
  - macOS 侧 `cargo xwin` 产出 PE32+ exe。
- Android：APK 构建、安装、冷启动、编辑、小记、日记、标签、AI、备份、便携包、设置、底部导航、返回键。
- S3：上传、拉取、冲突、冲突恢复、远端删除、恢复重传、GC。
- 备份：整库备份、数据库快照恢复、便携包导出/导入、quarantine。
- 身份/版本/边界门禁。

## 测试

- Rust：113（core 108 + Tauri 5）。
- Vitest：3737 passed / 2 skipped（532 files）。
- `tsc --noEmit`、`npm run check:tauri`、`git diff --check` 全部通过。

## 已知限制

- Windows 实机运行尚未验收；CI 构建/测试已通过。
- 旧 Electron/Capacitor 源码已从本分支删除。
- 移动端已切换独立 `src/apps/mobile` 入口；当前只完成壳层/小记/知识库列表/阅读/标签/日记第一版，编辑器和大量能力仍未迁移，见 `docs/MOBILE-UI-GAPS.md`。
- 导出简化：PDF 未支持；bitable ZIP、XLSX 样式/全字段、浏览器端仍有占位。
- 批量副本无进度事件/取消；回收站资产不回源补拉。

## 转正建议

1. Windows 实机跑一次安装/编辑/同步/备份。
2. 决定是否删除旧 Electron/Capacitor 源码与依赖。
3. 按产品优先级补 PDF/移动端独立 UI。
4. 合并 `tauri-rust-v2` 为主分支前保留本交付说明。
