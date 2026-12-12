import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("独立移动端 UI 边界", () => {
  it("移动入口走 Tauri adapter，不直接 invoke，也不引用旧桥", () => {
    const app = read("src/apps/mobile/MobileApp.tsx");
    expect(app).toContain('from "../../lib/native"');
    expect(app).toContain("installTauriMobileBack");
    expect(app).not.toContain("__TAURI_".concat("_"));
    expect(app).not.toMatch(/@tauri-apps\//);
    expect(app).not.toMatch(/@capacitor|electron-log|better-sqlite3/);
  });

  it("Android 入口确实加载独立移动 UI", () => {
    const main = read("src/main.tsx");
    expect(main).toContain('import("./apps/mobile/MobileApp")');
    expect(main).toContain('dataset.tauriMobileApp = "1"');
    expect(main).toContain("isTauriAndroid");
  });

  it("能力缺口文档存在且列出编辑器缺口", () => {
    const gap = path.join(ROOT, "docs/MOBILE-UI-GAPS.md");
    expect(existsSync(gap)).toBe(true);
    const text = readFileSync(gap, "utf8");
    expect(text).toContain("基础 Lakex 编辑");
    expect(text).toContain("没有移动端专用 dock");
    expect(text).toContain("现有小记编辑都走 Lakex 内核");
    expect(text).toContain("图片/附件 staging");
  });
});
