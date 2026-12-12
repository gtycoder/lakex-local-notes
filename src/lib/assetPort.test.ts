import { afterEach, describe, expect, it, vi } from "vitest";
import { addAssetAccessToken, stripAssetAccessToken, assetThumbWidthForCss, withLocalImageThumb, normalizeLocalAssetUrl } from "./assetPort";

afterEach(() => {
  vi.resetModules();
  if ("window" in globalThis) delete (globalThis as { window?: unknown }).window;
});

describe("asset access token rewriting", () => {
  it("keeps persisted content token-free while adding a runtime token", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeNative: { assetPort: 19876, assetToken: "runtime-secret" } },
    });
    vi.resetModules();
    const runtimeAssetPort = await import("./assetPort");
    const content = '<p><img src="http://127.0.0.1:19876/note/1796800419167_80dd9945.webp?date=1"></p> and https://example.test/a.png';
    const runtime = runtimeAssetPort.addAssetAccessToken(content);

    expect(runtime).toContain("token=runtime-secret");
    expect(runtimeAssetPort.stripAssetAccessToken(runtime)).toBe(content);
  });

  it("does not rewrite external URLs", () => {
    const content = "![x](https://example.test/image.png)";
    expect(addAssetAccessToken(content)).toBe(content);
    expect(stripAssetAccessToken(content)).toBe(content);
  });

  it("uses the Android runtime token interface for direct asset URLs", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeAssetToken: { getToken: () => "android-secret" } },
    });
    vi.resetModules();
    const runtimeAssetPort = await import("./assetPort");

    const url = "http://127.0.0.1:19876/note/image.webp";
    const externalUrl = "https://example.test/image.png";
    expect(runtimeAssetPort.withAssetAccessToken(url)).toContain("token=android-secret");
    expect(runtimeAssetPort.withAssetAccessToken(externalUrl)).toBe(externalUrl);
  });
});

describe("资产端口规范化（载入当前端口 / 保存规范 19876）", () => {
  const asset = "http://127.0.0.1:19905/n1/1796800419167_80dd9945.png";

  it("载入：任意本机端口 → 当前 ASSET_PORT；保存：→ 规范 19876 且去 token", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeNative: { assetPort: 19877, assetToken: "tok" } },
    });
    vi.resetModules();
    const runtime = await import("./assetPort");
    const loaded = runtime.addAssetAccessToken('<img src="' + asset + '">');
    expect(loaded).toContain("http://127.0.0.1:19877/n1/1796800419167_80dd9945.png?token=tok");
    const saved = runtime.stripAssetAccessToken(loaded);
    expect(saved).toContain("http://127.0.0.1:19876/n1/1796800419167_80dd9945.png");
    expect(saved).not.toContain("token=");
  });

  it("内核卡值（percent-encoded data: JSON）也归一：载入当前端口、保存 19876", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeNative: { assetPort: 19877, assetToken: "tok" } },
    });
    vi.resetModules();
    const runtime = await import("./assetPort");
    const file = "1796800419167_80dd9945.png";
    const value = { src: "http://127.0.0.1:19905/n1/" + file, name: file };
    const card = '<card type="inline" name="image" value="data:' + encodeURIComponent(JSON.stringify(value)) + '"></card>';
    const loaded = runtime.addAssetAccessToken(card);
    const loadedMatch = loaded.match(/value="data:([^"]+)"/);
    expect(loadedMatch).not.toBeNull();
    const decodedLoaded = decodeURIComponent(loadedMatch![1]);
    expect(decodedLoaded).toContain("http://127.0.0.1:19877/n1/" + file);
    expect(decodedLoaded).not.toContain("token=");
    const saved = runtime.stripAssetAccessToken(loaded);
    const savedMatch = saved.match(/value="data:([^"]+)"/);
    expect(savedMatch).not.toBeNull();
    const decodedSaved = decodeURIComponent(savedMatch![1]);
    expect(decodedSaved).toContain("http://127.0.0.1:19876/n1/" + file);
  });

  it("非资产的本机链接不动（避免改写用户贴的 localhost 链接）", () => {
    const content = '<a href="http://127.0.0.1:8080/foo">x</a>';
    expect(addAssetAccessToken(content)).toBe(content);
    expect(stripAssetAccessToken(content)).toBe(content);
  });
});

describe("normalizeLocalAssetUrl（跨端口同步不裂图）", () => {
  it("任意本机端口 → 当前 ASSET_PORT（默认 19876），路径/查询保留", () => {
    expect(normalizeLocalAssetUrl("http://127.0.0.1:19905/n1/a.png?w=1024")).toBe("http://127.0.0.1:19876/n1/a.png?w=1024");
    expect(normalizeLocalAssetUrl("http://localhost:19877/n1/a.png")).toBe("http://127.0.0.1:19876/n1/a.png");
  });

  it("外链 / 非 http / 空值原样", () => {
    expect(normalizeLocalAssetUrl("https://example.test/a.png")).toBe("https://example.test/a.png");
    expect(normalizeLocalAssetUrl("data:image/png;base64,xx")).toBe("data:image/png;base64,xx");
    expect(normalizeLocalAssetUrl("")).toBe("");
  });

  it("withAssetAccessToken 先归一再补 token", async () => {
    vi.resetModules();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeNative: { assetPort: 19876, assetToken: "t0k" } },
    });
    const runtime = await import("./assetPort");
    expect(runtime.withAssetAccessToken("http://127.0.0.1:19905/n1/a.png")).toBe("http://127.0.0.1:19876/n1/a.png?token=t0k");
  });
});

describe("withLocalImageThumb（task-26 显示缩略）", () => {
  const base = "http://127.0.0.1:19876/quick-notes/q1/a";

  it("本地 png/jpg/jpeg/webp → 加 ?w=", () => {
    expect(withLocalImageThumb(base + ".png", 1024)).toBe(base + ".png?w=1024");
    expect(withLocalImageThumb(base + ".jpg", 1024)).toBe(base + ".jpg?w=1024");
    expect(withLocalImageThumb(base + ".jpeg", 512)).toBe(base + ".jpeg?w=512");
    expect(withLocalImageThumb(base + ".webp", 256)).toBe(base + ".webp?w=256");
  });

  it("保留 token/其它 query，已有 w 替换", () => {
    expect(withLocalImageThumb(base + ".jpg?token=t", 1024)).toBe(base + ".jpg?token=t&w=1024");
    expect(withLocalImageThumb(base + ".jpg?w=256&token=t", 1024)).toBe(base + ".jpg?w=1024&token=t");
  });

  it("GIF/SVG/非图片扩展名 → 原样（资产服务不缩）", () => {
    expect(withLocalImageThumb(base + ".gif", 1024)).toBe(base + ".gif");
    expect(withLocalImageThumb(base + ".svg", 1024)).toBe(base + ".svg");
    expect(withLocalImageThumb(base + ".pdf", 1024)).toBe(base + ".pdf");
  });

  it("非本地资产（外部 URL/data/blob/lake-asset）→ 原样", () => {
    const external = "https://example.test/a.png";
    expect(withLocalImageThumb(external, 1024)).toBe(external);
    expect(withLocalImageThumb("data:image/png;base64,AAAA", 1024)).toBe("data:image/png;base64,AAAA");
    expect(withLocalImageThumb("blob:http://127.0.0.1:1421/u", 1024)).toBe("blob:http://127.0.0.1:1421/u");
    expect(withLocalImageThumb("lake-asset://q1/a.png", 1024)).toBe("lake-asset://q1/a.png");
  });

  it("width 非正/非法 → 原样", () => {
    expect(withLocalImageThumb(base + ".png", 0)).toBe(base + ".png");
    expect(withLocalImageThumb(base + ".png", -1)).toBe(base + ".png");
    expect(withLocalImageThumb(base + ".png", Number.NaN)).toBe(base + ".png");
  });
});

describe("localAssetDisplaySrc（D-08 本地资产显示 URL 单一组合）", () => {
  it("canonical URL → ?w= 档位 → token（顺序钉死；null = 原图）", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { lakeNative: { assetPort: 19876, assetToken: "runtime-secret" } },
    });
    vi.resetModules();
    const runtime = await import("./assetPort");

    const src = runtime.localAssetDisplaySrc("n1", "a.png", 1024);
    expect(src).toContain("/n1/a.png");
    expect(src).toContain("w=1024");
    expect(src).toContain("token=runtime-secret");
    // 历史上 4 处私有组合顺序还各不相同（bitableAssetUrl 注释自认）⇒ 这里钉死「先档位、后 token」。
    expect(src.indexOf("w=1024")).toBeLessThan(src.indexOf("token=runtime-secret"));

    const original = runtime.localAssetDisplaySrc("n1", "a.png", null);
    expect(original).toContain("/n1/a.png");
    expect(original).not.toContain("w=");
    expect(original).toContain("token=runtime-secret");
  });
});

describe("缩略图档位（CSS 宽度 × DPR，封顶 3×）", () => {
  /** 这个函数读 devicePixelRatio ⇒ 必须在 src/lib（core 层禁 DOM，check:core 会卡）。 */
  const withDpr = (dpr: number, fn: () => void) => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { devicePixelRatio: dpr } });
    try { fn(); } finally { delete (globalThis as { window?: unknown }).window; }
  };

  it("按 CSS 宽度选档", () => {
    withDpr(1, () => {
      expect(assetThumbWidthForCss(80)).toBe(128);
      expect(assetThumbWidthForCss(200)).toBe(256);
      expect(assetThumbWidthForCss(0)).toBeNull();
    });
  });

  it("DPR 计入", () => {
    withDpr(2, () => {
      expect(assetThumbWidthForCss(80)).toBe(256); // 160 设备像素 → 256
    });
  });

  it("超过最大档位 → null（用原图）", () => {
    withDpr(3, () => {
      expect(assetThumbWidthForCss(100)).toBe(512); // 300 → 512
      expect(assetThumbWidthForCss(400)).toBeNull(); // 1200 > 1024
    });
  });

  it("DPR 封顶 3×（不封顶会算成 1000 → 1024）", () => {
    withDpr(10, () => {
      expect(assetThumbWidthForCss(100)).toBe(512);
    });
  });
});
