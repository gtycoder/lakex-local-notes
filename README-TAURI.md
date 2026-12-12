# LakexLocalNote (Tauri)

这是新应用 **LakexLocalNote**，与旧 LakexLocalNotes 并存：

- macOS bundle id: `com.lakexlocalnote.tauri`
- Android applicationId: `com.lakexlocalnote.tauri`
- 数据目录: `~/Library/Application Support/lakex-local-notes-tauri[-dev]`
- 新 App 首次启动自动建库（欢迎笔记本、回收站、搜索账本、小记库）

## 开发

```bash
npm ci
npm run tauri:dev
```

## 质量门禁

```bash
cargo test --manifest-path crates/lakex-core/Cargo.toml
npx tsc --noEmit
npm run check:tauri
git diff --check
```

## 构建

```bash
npm run build:web
npx tauri build --debug
```

Android（需要 JDK 21 + Android SDK/NDK）：

```bash
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export NDK_HOME=$ANDROID_HOME/ndk/27.2.12479018
export JAVA_HOME=/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home
npx tauri android build --debug --apk --target aarch64
```

## 当前范围

- Rust 后端：笔记/目录/回收站/小记/标签/搜索/历史/资产/S3 读与快照。
- 前端：现有桌面 React UI；Android 使用过渡壳层（目录抽屉 + 全宽内容）。
- S3 完整发布/合并/基线、移动端原生插件、Windows 实机验收仍待完成。
