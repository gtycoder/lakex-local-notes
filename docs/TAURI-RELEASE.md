# Tauri 构建与交付

## 产物

- 桌面 macOS：`src-tauri/target/debug/bundle/macos/LakexLocalNote.app`
- Android：`src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`

## 一键构建

```bash
bash scripts/build-tauri-release.sh
bash scripts/build-tauri-release.sh --android
```

## 门禁

- `npx tsc --noEmit`
- `node scripts/check-tauri-boundaries.mjs`
- `cargo test --manifest-path crates/lakex-core/Cargo.toml`
- 桌面构建
- Android 构建（可选）

## 包身份

- productName: `LakexLocalNote`
- macOS bundle / Android applicationId: `com.lakexlocalnote.tauri`
- 版本：`0.1.0`
