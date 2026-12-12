// @vitest-environment jsdom
/**
 * 数据表卡跨文档粘贴 · 引用重写层单测（261209）。
 *
 * 只 mock `window.lakeNative.copyNoteAssets`（不碰真实 IPC/磁盘）；断言重点是：
 * ① 一次 IPC 带齐去重后的源磁盘名，目标 id 是粘贴目标；
 * ② 返回引用只换 filename/url，name/size/mime 保留原值；
 * ③ 部分失败只进 failures（失败项不出现 refs），不阻断其它文件；
 * ④ IPC 整条失败也聚合为 failures；id 为空是调用方错误，同步抛。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CopyNoteAssetsRequest,
  CopyNoteAssetsResult,
} from "../../lib/native";
import {
  copyDataTableAssetsToDocument,
} from "./dataTableAssetCopy";

type CopyFn = (request: CopyNoteAssetsRequest) => Promise<CopyNoteAssetsResult>;

interface FakeWindow { lakeNative?: { copyNoteAssets: CopyFn } }
const fakeWindow = window as unknown as FakeWindow;

const PDF_REF = {
  filename: "1700000000000_aaaaaaaa.pdf",
  url: "http://127.0.0.1:19877/source/1700000000000_aaaaaaaa.pdf",
  name: "季度报告.pdf",
  size: 1234,
  mime: "application/pdf",
};
const PNG_REF = {
  filename: "1700000000001_bbbbbbbb.png",
  url: "http://127.0.0.1:19877/source/1700000000001_bbbbbbbb.png",
  name: "截图.png",
  size: 456,
  mime: "image/png",
};
const GIF_REF = {
  filename: "1700000000002_cccccccc.gif",
  url: "http://127.0.0.1:19877/source/1700000000002_cccccccc.gif",
  name: "动图.gif",
  size: 789,
  mime: "image/gif",
};

afterEach(() => {
  delete fakeWindow.lakeNative;
  vi.restoreAllMocks();
});

describe("copyDataTableAssetsToDocument：跨文档资产复制 + 引用重写", () => {
  it("调一次 IPC（去重后的源名），返回目标文档的新 filename/url 并保留展示元数据", async () => {
    const calls: CopyNoteAssetsRequest[] = [];
    fakeWindow.lakeNative = {
      copyNoteAssets: async (request) => {
        calls.push(request);
        return {
          refs: [
            {
              sourceFilename: PDF_REF.filename,
              filename: "1800000000000_cccccccc.pdf",
              url: "http://127.0.0.1:19877/target/1800000000000_cccccccc.pdf",
              size: 1,
              mime: "application/octet-stream",
            },
            {
              sourceFilename: PNG_REF.filename,
              filename: "1800000000001_dddddddd.png",
              url: "http://127.0.0.1:19877/target/1800000000001_dddddddd.png",
              size: 2,
              mime: "application/octet-stream",
            },
          ],
          failures: [],
        };
      },
    };

    const result = await copyDataTableAssetsToDocument("source", "target", [PDF_REF, PNG_REF]);

    expect(calls).toEqual([{
      sourceNoteId: "source",
      targetNoteId: "target",
      filenames: [PDF_REF.filename, PNG_REF.filename],
    }]);
    expect(result.failures).toEqual([]);
    expect(result.refs).toEqual([
      {
        ...PDF_REF,
        filename: "1800000000000_cccccccc.pdf",
        url: "http://127.0.0.1:19877/target/1800000000000_cccccccc.pdf",
      },
      {
        ...PNG_REF,
        filename: "1800000000001_dddddddd.png",
        url: "http://127.0.0.1:19877/target/1800000000001_dddddddd.png",
      },
    ]);
  });

  it("部分失败：成功项按原顺序写新引用，失败项只进 failures（带展示名 + 可读原因）", async () => {
    fakeWindow.lakeNative = {
      copyNoteAssets: async () => ({
        refs: [
          {
            sourceFilename: PDF_REF.filename,
            filename: "1800000000000_cccccccc.pdf",
            url: "http://127.0.0.1:19877/target/1800000000000_cccccccc.pdf",
            size: 1234,
            mime: "application/pdf",
          },
          {
            sourceFilename: GIF_REF.filename,
            filename: "1800000000002_eeeeeeee.gif",
            url: "http://127.0.0.1:19877/target/1800000000002_eeeeeeee.gif",
            size: 789,
            mime: "image/gif",
          },
        ],
        failures: [{ filename: PNG_REF.filename, reason: "文件超过 25 MiB 上限（27000000 字节）" }],
      }),
    };

    const result = await copyDataTableAssetsToDocument("source", "target", [PDF_REF, PNG_REF, GIF_REF]);

    // 顺序 = 入参首次出现顺序且剔除失败项 ⇒ 调用方可按同序数组建映射。
    expect(result.refs.map((ref) => ref.filename)).toEqual([
      "1800000000000_cccccccc.pdf",
      "1800000000002_eeeeeeee.gif",
    ]);
    expect(result.failures).toEqual([{
      filename: PNG_REF.filename,
      name: PNG_REF.name,
      reason: "文件超过 25 MiB 上限（27000000 字节）",
    }]);
  });

  it("同一批重复源文件名只请求一次，结果保持首次出现顺序", async () => {
    const calls: CopyNoteAssetsRequest[] = [];
    fakeWindow.lakeNative = {
      copyNoteAssets: async (request) => {
        calls.push(request);
        return {
          refs: request.filenames.map((sourceFilename, index) => ({
            sourceFilename,
            filename: `18000000000${index}0_eeeeeeee.pdf`,
            url: `http://127.0.0.1:19877/target/18000000000${index}0_eeeeeeee.pdf`,
            size: 1,
            mime: "application/pdf",
          })),
          failures: [],
        };
      },
    };

    const duplicate = { ...PDF_REF, name: "另一个名字（同文件）" };
    const result = await copyDataTableAssetsToDocument("source", "target", [PDF_REF, PNG_REF, duplicate]);

    expect(calls[0].filenames).toEqual([PDF_REF.filename, PNG_REF.filename]);
    expect(result.refs).toHaveLength(2);
    // 首次出现的引用为胜（后出现的同名引用不参与重写）。
    expect(result.refs[0].name).toBe(PDF_REF.name);
    expect(result.failures).toEqual([]);
  });

  it("IPC 整条失败 ⇒ 全部聚合为 failures，不抛给 UI", async () => {
    fakeWindow.lakeNative = {
      copyNoteAssets: async () => {
        throw new Error("原生桥接未就绪");
      },
    };

    const result = await copyDataTableAssetsToDocument("source", "target", [PDF_REF, PNG_REF]);

    expect(result.refs).toEqual([]);
    expect(result.failures.map((item) => item.filename)).toEqual([PDF_REF.filename, PNG_REF.filename]);
    for (const item of result.failures) expect(item.reason).toContain("原生桥接未就绪");
  });

  it("主进程漏回某条结果 ⇒ 该条记为失败，不静默写回源引用", async () => {
    fakeWindow.lakeNative = {
      copyNoteAssets: async () => ({
        refs: [{
          sourceFilename: PDF_REF.filename,
          filename: "1800000000000_cccccccc.pdf",
          url: "http://127.0.0.1:19877/target/1800000000000_cccccccc.pdf",
          size: 1234,
          mime: "application/pdf",
        }],
        failures: [],
      }),
    };

    const result = await copyDataTableAssetsToDocument("source", "target", [PDF_REF, PNG_REF]);

    expect(result.refs).toHaveLength(1);
    expect(result.failures).toEqual([{
      filename: PNG_REF.filename,
      name: PNG_REF.name,
      reason: "主进程未返回该资产的复制结果",
    }]);
  });

  it("空引用列表不调 IPC", async () => {
    const copyNoteAssets = vi.fn<CopyFn>();
    fakeWindow.lakeNative = { copyNoteAssets };

    const result = await copyDataTableAssetsToDocument("source", "target", []);

    expect(result).toEqual({ refs: [], failures: [] });
    expect(copyNoteAssets).not.toHaveBeenCalled();
  });

  it("文档 id 为空是调用方错误：同步抛且不调 IPC", async () => {
    const copyNoteAssets = vi.fn<CopyFn>();
    fakeWindow.lakeNative = { copyNoteAssets };

    await expect(copyDataTableAssetsToDocument("", "target", [PDF_REF])).rejects.toThrow("sourceNoteId");
    await expect(copyDataTableAssetsToDocument("source", "  ", [PDF_REF])).rejects.toThrow("targetNoteId");
    expect(copyNoteAssets).not.toHaveBeenCalled();
  });
});
