#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH"
npx tsc --noEmit
node scripts/check-tauri-boundaries.mjs
cargo test --manifest-path crates/lakex-core/Cargo.toml
npx --yes @tauri-apps/cli@2 build --debug --bundles app
if [[ "${1:-}" == "--android" ]]; then
  export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
  export NDK_HOME=/opt/homebrew/share/android-commandlinetools/ndk/27.2.12479018
  export JAVA_HOME=/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home
  npx --yes @tauri-apps/cli@2 android build --debug --apk --target aarch64
fi
