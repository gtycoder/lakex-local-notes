# Tauri + Rust 全量迁移架构（v2）

分支：tauri-rust-v2（从 master / v1.7.2 新建）
目标：交付一个去掉 Electron、去掉 Capacitor 插件桥、统一 Rust 后端的新应用；桌面与 Android 同时推进。

## 1. 边界

### 前端（WebView / TypeScript）

- 页面、布局、主题、交互、输入法、选区；
- Lake / Univer / Drawnix / Ink 的编辑器实例与文档模型；
- 视图状态、乐观更新、加载态；
- 只通过 src/lib/native.ts -> src/lib/tauri/install.ts 调后端；
- 不直接访问 SQLite、文件系统、S3、密钥。

### 后端（Rust）

- SQLite、正文/资产文件、历史、回收站；
- S3 同步、pointer/index、资产声明、基线；
- 搜索索引、AI 网络、更新、导入导出；
- 平台适配（macOS/Windows/Android）；
- 后台任务与不变量。

### 契约

- Rust serde DTO 是唯一契约来源；
- 后续用 ts-rs/specta 生成 TypeScript 类型；
- 跨语言只共享类型/JSON Schema/golden fixtures，不共享运行时实现。

## 2. 目录

    crates/lakex-core/     # 纯 Rust，不依赖 Tauri/UI
      contracts.rs         # DTO
      paths.rs             # 数据路径
      store.rs             # SQLite/正文/保存
    src-tauri/             # 薄 Tauri 适配层
      src/lib.rs           # commands + asset server
      tauri.conf.json
    src/lib/tauri/         # 前端唯一 invoke adapter
    docs/TAURI-MIGRATION.md

## 3. 数据兼容

**261211 用户裁决：允许新 App 身份，历史数据/旧 localStorage/旧密钥/Android 签名不要求兼容。**
- 可以使用新 bundle id / Android applicationId；旧数据可与旧 App 并存；
- 仍保留可选的导入导出（便携包）作为用户迁移手段；
- 新 App 使用独立 bundle id；开发期可继续用旧 dev 目录验证读写，生产默认数据目录待 onboarding（新建空库/导入便携包）。
- 桌面测试仍可用旧 dev 目录，Android 测试仍可用旧数据，仅为验证数据读取能力；
- 以下是原兼容目标，保留为“若要原地升级”的检查表：
- 桌面继续使用 ~/Library/Application Support/lakex-local-notes[-dev]，不使用 Tauri identifier 默认目录；
- Android 若原地升级，必须继续使用 com.lakexlocalnotes.android + 原签名 + 递增 versionCode；
- 正文格式不变：notes/*.lake、usheets/*.usheet.json、bitables/*.bitable.json、boards/*.board.json、inks/*.ink.json；
- SQLite schema 不变；Rust 打开现有 DB，不重建、不擅自写 user_version；
- 资产继续服务在 127.0.0.1:19876，保持 /{noteId}/{file}、?w、?base64=1、Range；
- S3 pointer/index/资产声明/基线保持 v3 格式；
- localStorage 需要一次性迁移（origin 变化）；secrets 需要复用 machine.key / SecretBox 文件，否则重新输入。

## 4. Tauri 命令面（目标，非 1:1 IPC）

查询：
- q_workspace：bootstrap + tree + summaries
- q_note：read + digest + paths
- q_trash、q_history、q_asset、q_quicknote、q_tags、q_sync、q_ai、q_platform

写命令：
- c_note_save、c_tree、c_trash、c_history、c_asset、c_quicknote、c_tags、c_sync、c_backup、c_ai、c_update、c_shell

事件：
- sync-progress、note-body-changed、library-changed、pending-summary-changed、
  update-state、portable-export-progress、duplicate-progress、ai:stream（Channel）、
  open-settings、window-fullscreen

当前已实现（第 7 轮）：
- 桌面读：bootstrap/list_tree/read_note/save_note/note_paths/digest；真实 .app 已打开 118 篇开发库。
- 桌面写：create_note/create_folder/rename/icon/move/soft-delete/restore/purge/empty_trash；端到端 smoke 通过。
- 小记：QuickStore 读 + QuickWriteStore 写（创建/更新/标签），smoke 通过；小记 UI 已显示真实列表。
- 历史：HistoryStore 列表/快照/统计。
- 搜索：SearchStore 现有 FTS + 中文分段 + LIKE 兜底。
- 资产：本地 HTTP（Range/缩略/base64）+ upload_resource；quick-notes 资产路由。
- S3：SecretCipher 解 machine.key；真实桶 pointer/lake index/quick index 已读；真实 roundtrip PUT/LIST/DELETE 4 对象成功并清理。
- S3 远端导入：真实桶 smoke 导入 5 篇文档 / 9 个目录 / 5 份正文，0 缺失；当前为“新工作区覆盖导入”，合并/发布仍未做。
- 新 App 身份：productName `LakexLocalNote`、bundle id / Android applicationId `com.lakexlocalnote.tauri`、版本 0.1.0、Android versionCode 1；与旧 App 并存。
- Android：MobileStore 直接打开现有 Capacitor DB + files 根，真实移动库可见；当前仍为只读，桌面 UI。

## Android 首切片发现

- Tauri app_data_dir() = /data/user/0/<pkg>，现有 Capacitor 移动数据在 files/ 根（notes、note-assets、quick-notes、databases/…）；
- 生产必须实现 MobileLayout 适配：body/asset root = files，DB = databases/lakex-local-notes-mobileSQLite.db（真机文件名；兼容无后缀的旧写法）；不能按桌面 workspace-default 读取；
- 新 App 已改为独立 applicationId + versionCode 1；旧包名/旧数据仅在开发验证时使用；
- 同 applicationId + 同签名可覆盖安装；本次 debug 安装保留了旧数据，但 Tauri 启动时按 workspace-default 找不到文件，需 layout adapter；
- 资产服务仍需 127.0.0.1:19876 + 允许 http://tauri.localhost；
- Android 系统栏/键盘/16 个 Capacitor 插件未开始。

## 5. 移动端

- Rust 负责：资产服务、BodyStore、AssetSync、AI、AssetUsage、导入导出的字节/SQLite 部分；
- Kotlin Tauri 插件负责：Activity/Context/intents/WebView（更新安装、PDF 渲染、相机、分享、文件选择、输入法、触控笔、快捷方式、崩溃日志）；
- 保留 Tauri WebView -> Rust IPC；去掉的是 Capacitor 的 JS -> Java 插件桥，不是所有桥；
- 生产可使用新 applicationId/签名（用户已允许）；若要原地升级才需保持；开发期仍用旧包名/旧数据验证读取能力。
- 先做 manifest/origin/asset server 兼容，再逐个替换 16 个插件。

## 6. 迁移阶段与闸门

1. Shell + contracts + read-only data plane：真实开发库能打开树/文档（已完成第一切片）。
2. 写平面：保存/正文/资产/回收站/历史，带事务与版本守卫。
3. 资产与安全：上传/下载/缩略/base64、密钥、S3 配置迁移。
4. 搜索/导出/备份。
5. S3 同步协议（canonical JSON/hash 必须与 TS oracle 对拍）。
6. 后台任务/更新/原生菜单。
7. 移动端垂直切片 + 16 插件逐个替换。
8. 删除 Electron/Capacitor 旧路径；全量测试与发布构建。

每个阶段必须：
- Rust 单测/契约测试通过；
- TypeScript 类型/现有 vitest 不回归；
- 真实数据只读对拍（笔记数/树/正文 hash）；
- 写操作先备份，再做写入对拍；
- 桌面 app 可启动，移动端设备级验收。

## 7. 风险

- IPC 198 个不能 1:1 复刻；按领域收口。
- 写路径守卫/事务必须在 Rust，不能留在 WebView。
- 资产 URL 绝对地址不能改写正文，否则全量重传。
- localStorage/secrets/Android 签名是数据连续性风险，不是格式风险。
- Tauri Android 仍需 Kotlin/JNI 处理平台能力；不能宣称“纯 Rust、无桥”。
