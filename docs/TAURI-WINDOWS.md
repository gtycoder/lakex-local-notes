# Tauri Windows 构建

## 环境

- Windows 10/11 x64
- Node 24
- Rust stable，target `x86_64-pc-windows-msvc`
- Visual Studio Build Tools（Desktop development with C++）
- WebView2 Runtime
- Git Bash 或 PowerShell

## 本机构建

```powershell
npm ci
npm run check:tauri
cargo test --manifest-path crates/lakex-core/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --lib
npx --yes @tauri-apps/cli@2 build --debug --no-bundle
```

产物：

```text
src-tauri/target/debug/lakex-desktop.exe
```

正式包可去掉 `--no-bundle`，生成 NSIS/MSI（按 `tauri.conf.json` bundle targets）。

## CI

`.github/workflows/tauri-windows.yml`：

- `windows-latest`
- npm ci
- tsc
- `npm run check:tauri`
- core tests
- Tauri tests（诊断）
- debug exe + artifact

## macOS 交叉构建（已实测）

不需要 Windows 机器也能产出 PE32+ exe：

```bash
brew install llvm
cargo install cargo-xwin --locked
export PATH="/opt/homebrew/opt/llvm/bin:$HOME/.cargo/bin:$PATH"
export AR_x86_64_pc_windows_msvc=/opt/homebrew/opt/llvm/bin/llvm-ar
export RANLIB_x86_64_pc_windows_msvc=/opt/homebrew/opt/llvm/bin/llvm-ranlib
cargo xwin build --manifest-path src-tauri/Cargo.toml \
  --target x86_64-pc-windows-msvc --bin lakex-desktop
```

产物：

```text
src-tauri/target/x86_64-pc-windows-msvc/debug/lakex-desktop.exe
```

实测：56MB，`file` 识别为 `PE32+ executable (console) x86-64, for MS Windows`；debug 构建为 console 子系统，release 才是 windows 子系统。链接阶段有 `LNK4099` PDB 警告，不影响产物。

## 已知


- macOS 上交叉 `cargo check --target x86_64-pc-windows-msvc` 会在 `ring` 的 C 编译阶段因缺少 Windows SDK `assert.h` 失败，属宿主工具链限制。
- `tauri::generate_context!` 是编译期宏，**必须先有 `dist/`**；Windows 单测前需 `npm run build:web`，否则 proc macro 会 panic（曾因 `continue-on-error` 被掩盖）。
- Windows runner 已验证通过：TypeScript、Tauri gates、core tests、Tauri 单测、debug exe 构建/上传全部 success（run 48922854159，head 5e8d2fcb）。
- GitHub Actions 产物：`lakex-windows-debug`（约 33.9MB，artifact 16594114269）；Windows 实机运行仍需最终验收。
