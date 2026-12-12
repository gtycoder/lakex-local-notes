# Tauri 迁移 100 轮阶段报告

## 结论

`tauri-rust-v2` 已形成可运行、可构建、可同步的 Tauri 2 + Rust 新应用：

- 桌面 LakeNative 208/208 方法有 adapter 实现或明确占位。
- 生产桌面 `src` 无 Electron / Capacitor import；`check:tauri` 会阻止生产 UI 再引入两者（`src/mobile` 旧代码除外）。
- Rust 测试 113（core 108 + Tauri 5）；Vitest 3737 passed / 2 skipped。
- macOS `.app` 可构建运行。
- Android Tauri APK 可在模拟器安装运行。
- S3 上传、拉取、冲突、冲突恢复、远端删除、恢复重传均用 loopback S3 实测；Android 备份恢复/便携包导入实机通过。

## 已验证

- 文档新建/编辑/保存/重命名/回收站/恢复
- 目录树/抽屉
- 小记创建/编辑/图片 staging
- 标签页
- 日记创建/编辑/日记转小记/小记转文档
- 设置页/S3 配置弹窗
- 整库备份、便携包导出/导入
- S3 上传、拉取、冲突、删除传播、恢复重传
- 手机底部空间导航

## 未完成

- Windows runner 结果（workflow 已提交，run 仍 in_progress）
- 完全独立的移动端页面结构（当前为桌面 UI + 手机壳层）
- 旧 `src/mobile` / `android/` Capacitor 代码未删除
- 少量 adapter 占位（浏览器端、副本进度/取消、回收站资产补拉）
- CI 旧队列仍可能阻塞

## 门禁

```bash
npx tsc --noEmit
npm run check:tauri
cargo test --manifest-path crates/lakex-core/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --lib
npx --yes @tauri-apps/cli@2 build --debug --bundles app
npx --yes @tauri-apps/cli@2 android build --debug --apk --target aarch64
```
