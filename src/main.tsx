import React from "react";
import ReactDOM from "react-dom/client";
import { installPasteInterceptor } from "./features/editor/clipboardHtml";
import { installImageCopyBridge } from "./features/editor/imageCopyBridge";
import { loadSettings } from "./lib/settings";
import { applyTheme } from "./lib/theme";
import { rlog } from "./lib/log";
// 261115 A21：入口即补齐 ES2023/2024 方法（桌面原生支持 ⇒ 空操作；老 Android WebView 靠它启动）。
import { installEs2024Fallbacks } from "./lib/es2024Fallback";
import { installTauriNative, isTauriAndroid } from "./lib/tauri/install";

// 独立移动端入口：Android Tauri 不加载桌面壳层，也不安装旧的注入式手机导航。
const isStandaloneMobile = isTauriAndroid();
if (isStandaloneMobile) {
  document.documentElement.dataset.tauriMobileApp = "1";
  document.body.classList.add("lake-mobile");
}

// Tauri host: install the single renderer→Rust adapter before any feature calls native.
installTauriNative();

installEs2024Fallbacks();

// 首帧前应用主题，避免闪烁（App 挂载后的 settings 订阅会继续跟随变化）
applyTheme(loadSettings().theme);

// 全局异常兜底（261023）：未捕获异常 / 未处理的 Promise 拒绝一律走 error 级落盘，
// 否则它们只会出现在 DevTools 控制台、出问题时日志里什么都没有。
window.addEventListener("error", (event) => {
  rlog.error("window", "未捕获异常", event.error ?? event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  rlog.error("window", "未处理的 Promise 拒绝", event.reason);
});
rlog.info("boot", "renderer 启动", { debug: rlog.debugEnabled });

// 开发期字体试用切换器（P3：试用后定默认；不进设置项、不落盘、仅 dev）
if (import.meta.env.DEV) void import("./lib/fontTrial").then((m) => m.installFontTrial());

// 开发期「未分层全局 CSS」探针（261021）：第三方 CSS 若绕过 @layer 进文档，控制台立刻可见；
// 判据与产物审计共用 src/lib/cssLayerScan.ts。e2e 可调 window.__cssLayerProbe() 取命中。
if (import.meta.env.DEV) void import("./lib/cssLayerProbe").then((m) => m.installCssLayerProbe());

// 开发期「第三方控件叠了全局焦点环」探针（261023）：表格/内核弹窗里的输入框若又出现两层边框，
// 聚焦时控制台立刻报；e2e 可调 window.__vendorFocusProbe() 取命中（空数组 = 干净）。
if (import.meta.env.DEV) void import("./lib/vendorFocusProbe").then((m) => m.installVendorFocusProbe());

// 必须在编辑器创建前安装：拦截粘贴时对 text/html 的读取（原生 paste 的 DataTransfer 只读）
installPasteInterceptor();

// 内核图片卡「复制」按钮改走我们的复制入口（写真实图片字节；内核私有 ne-clipboard 里的本地 canonical
// URL 粘到外部应用拿不到图片）。见 imageCopyBridge.ts。
installImageCopyBridge();

const root = ReactDOM.createRoot(document.getElementById("root")!);

if (isStandaloneMobile) {
  void import("./apps/mobile/MobileApp").then(({ MobileApp }) => {
    root.render(
      <React.StrictMode>
        <MobileApp />
      </React.StrictMode>
    );
  });
} else {
  void Promise.all([
    import("./App"),
    import("./styles/index.css"),
    import("./styles/vendor-focus.css"),
    import("./styles/window-chrome.css"),
  ]).then(([{ App }]) => {
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
  });
}
