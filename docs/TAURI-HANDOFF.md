# Tauri 交接（第 40 轮）

## 当前状态

- 分支：`tauri-rust-v2`
- 最新提交：`61ba3ebe9`
- 新远端正本：
  - Gitee `gtycoder/lakex-local-note`
  - GitHub `gtycoder/lakex-local-note`
- Rust 测试：**97 passed / 0 failed**
- `tsc --noEmit`、`check:tauri`、`git diff --check`：通过
- 桌面 `.app` 构建通过
- 新 Android 包：`com.lakexlocalnote.tauri`，最新 APK 构建通过

## 已完成能力

- 桌面数据面：文档/目录/回收站/历史/小记/标签/搜索/资产
- 桌面写平面：新建各文档类型、重命名、图标、移动、软删、恢复、清空回收站
- 小记：创建/更新/标签/软删/恢复/彻底删除/回收站
- 历史：创建/恢复/删除/保留策略/清理/上次清理记录
- 搜索：FTS 维护/重建/中文分段
- 资产：上传、HTTP 服务、S3 资产声明与下载
- S3：读取、导入、完整快照发布、首次发布锁、LWW 合并、基线删除传播、冲突记录/恢复
- 运维：整库备份/轮转/整目录恢复、占用统计、数据健康检查、日志读取
- 设置：macOS/Windows/Linux 原生设置菜单；Android 设置入口
- Android：新包、首启建库、全宽内容区、目录抽屉、状态栏避让

## 未完成（不能转正）

- S3 严格三方（内容/位置/锁）合并与删除/冲突完整语义
- 移动端真实 UI 与原生插件
- AI、更新中心、便携导入导出、资源管理、草稿
- Windows 实机验收
- Electron/Capacitor 代码与依赖清理
- CI 稳定全绿

## 下次继续

1. 读 `docs/TAURI-STATUS.md`
2. 从最新 `s3_sync`/移动端二选一继续，不要同时开太多域
3. 任何新的写路径都补 Rust 测试 + `tsc` + `check:tauri`
