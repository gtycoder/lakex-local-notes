// @vitest-environment jsdom
/**
 * 数据表卡附件层单测（261209）。
 *
 * 用 jsdom：picker 需要 DOM，clipboard/drop 用最小事件对象，File 的 arrayBuffer 走 jsdom Blob 实现。
 * 只 mock `window.lakeNative.uploadResource`（不碰真实 IPC/磁盘）；断言重点是：
 * ① 字节按 `{ bytes, filename }` 交 IPC、noteId 是本篇；② 卡的 `filename` 取 URL 末段（磁盘名）而不是
 * IPC 返回的展示名；③ 空/超限不读字节不调 IPC；④ 单个失败不阻断其它；⑤ picker 取消不悬挂。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResourceUploadOutput } from "../../lib/types";
import {
  collectClipboardFiles,
  collectDropFiles,
  DATA_TABLE_MAX_FILE_BYTES,
  isDataTableImageRef,
  pickDataTableFiles,
  removeDataTableAsset,
  uploadDataTableFiles,
  type DataTableAssetRef,
} from "./dataTableAssets";

type UploadFn = (
  input: { bytes: Uint8Array; filename: string },
  noteId: string,
) => Promise<ResourceUploadOutput>;

interface FakeWindow { lakeNative?: { uploadResource: UploadFn } }
const fakeWindow = window as unknown as FakeWindow;

function setNative(uploadResource: UploadFn): void {
  fakeWindow.lakeNative = { uploadResource };
}

/** 构造一条 canonical 本地资产 URL 的 IPC 返回（`filename` 默认与磁盘名一致，附件场景可覆盖成展示名）。 */
function outputFor(diskName: string, patch: Partial<ResourceUploadOutput> = {}): ResourceUploadOutput {
  const url = `http://127.0.0.1:19877/n1/${diskName}`;
  return { url, resourceRef: url, filename: diskName, mimeType: "application/octet-stream", size: 1, ...patch };
}

function fileOf(name: string, bytes: number[], type = "application/octet-stream"): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

afterEach(() => {
  delete fakeWindow.lakeNative;
  document.querySelectorAll('input[type="file"]').forEach((el) => el.remove());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("uploadDataTableFiles：字节走宿主资产管线", () => {
  it("逐文件读字节 → native.uploadResource，ref.filename 取 URL 末段磁盘名、name 保留原始名", async () => {
    const calls: Array<{ input: { bytes: Uint8Array; filename: string }; noteId: string }> = [];
    setNative(async (input, noteId) => {
      calls.push({ input, noteId });
      if (input.filename === "截图.png") {
        // 图片：主进程返回的 filename 就是磁盘名。
        return outputFor("1723000000000_aaaaaaaa.png", { mimeType: "image/png", size: 4 });
      }
      // 附件：主进程返回的 filename 是展示名，磁盘名只在 URL 末段（坑：不能拿它当路径）。
      return outputFor("1723000000001_bbbbbbbb.pdf", { filename: "需求文档.pdf", mimeType: "application/pdf", size: 2 });
    });

    const result = await uploadDataTableFiles([
      fileOf("截图.png", [1, 2, 3, 4], "image/png"),
      fileOf("需求文档.pdf", [5, 6], "application/pdf"),
    ], "n1");

    expect(result.failures).toEqual([]);
    expect(result.refs).toEqual([
      {
        filename: "1723000000000_aaaaaaaa.png",
        url: "http://127.0.0.1:19877/n1/1723000000000_aaaaaaaa.png",
        name: "截图.png",
        size: 4,
        mime: "image/png",
      },
      {
        filename: "1723000000001_bbbbbbbb.pdf",
        url: "http://127.0.0.1:19877/n1/1723000000001_bbbbbbbb.pdf",
        name: "需求文档.pdf",
        size: 2,
        mime: "application/pdf",
      },
    ]);
    expect(calls.map((call) => call.noteId)).toEqual(["n1", "n1"]);
    expect(calls.map((call) => call.input.filename)).toEqual(["截图.png", "需求文档.pdf"]);
    expect(Array.from(calls[0].input.bytes)).toEqual([1, 2, 3, 4]);
    expect(Array.from(calls[1].input.bytes)).toEqual([5, 6]);
  });

  it("同一批不去重：同名同内容也各自落盘一次（去重由调用方负责）", async () => {
    const upload = vi.fn<UploadFn>(async (input) => outputFor(`172300000000${input.bytes.length}_aaaaaaaa.txt`, { size: input.bytes.length }));
    setNative(upload);
    const duplicate = fileOf("同名.txt", [7]);

    const result = await uploadDataTableFiles([duplicate, duplicate], "n1");

    expect(result.failures).toEqual([]);
    expect(result.refs).toHaveLength(2);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("空文件与超 25 MiB 文件：本地拒绝，不读字节、不调 IPC；其余文件照常上传", async () => {
    const upload = vi.fn<UploadFn>(async (input) => outputFor("1723000000002_cccccccc.bin", { size: input.bytes.length }));
    setNative(upload);
    const oversizeRead = vi.fn(async () => new ArrayBuffer(0));
    const oversize = { name: "大包.zip", size: DATA_TABLE_MAX_FILE_BYTES + 1, arrayBuffer: oversizeRead } as unknown as File;

    const result = await uploadDataTableFiles([
      new File([], "空文件.txt"),
      oversize,
      fileOf("刚好.txt", [1]),
    ], "n1");

    expect(oversizeRead).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(result.refs.map((ref) => ref.name)).toEqual(["刚好.txt"]);
    expect(result.failures.map((failure) => failure.code)).toEqual(["empty", "too-large"]);
    expect(result.failures[0].message).toContain("空文件");
    expect(result.failures[1].message).toContain("25 MiB");
    // 只超 1 字节：体积格式化后与上限同为「25 MiB」⇒ 文案补精确字节数（否则读起来像 25 > 25）
    expect(result.failures[1].message).toContain("26214401 字节");
  });

  it("恰好等于上限的文件不算超限（边界等号放行）", async () => {
    const upload = vi.fn<UploadFn>(async () => outputFor("1723000000003_dddddddd.bin", { size: DATA_TABLE_MAX_FILE_BYTES }));
    setNative(upload);
    // 用假 File 避免测试真分配 25 MiB；size 走预检，arrayBuffer 返回少量真实字节。
    const atLimit = {
      name: "刚好.bin",
      size: DATA_TABLE_MAX_FILE_BYTES,
      arrayBuffer: vi.fn(async () => new Uint8Array([1, 2]).buffer),
    } as unknown as File;

    const result = await uploadDataTableFiles([atLimit], "n1");

    expect(result.failures).toEqual([]);
    expect(upload).toHaveBeenCalledTimes(1);
    // size 取 IPC 返回的有效值（不是本地读到的 2 字节）。
    expect(result.refs[0].size).toBe(DATA_TABLE_MAX_FILE_BYTES);
  });

  it("多文件部分失败：单个 IPC 失败只进 failures，后续文件继续上传", async () => {
    const upload = vi.fn<UploadFn>(async (input) => {
      if (input.filename === "坏.pdf") throw new Error("磁盘写入失败");
      return outputFor(`1723000000000_${input.filename === "好1.txt" ? "aaaaaaaa" : "bbbbbbbb"}.${input.filename === "好1.txt" ? "txt" : "md"}`, { size: input.bytes.length });
    });
    setNative(upload);

    const result = await uploadDataTableFiles([
      fileOf("好1.txt", [1]),
      fileOf("坏.pdf", [2], "application/pdf"),
      fileOf("好2.md", [3], "text/markdown"),
    ], "n1");

    expect(result.refs.map((ref) => ref.name)).toEqual(["好1.txt", "好2.md"]);
    expect(result.failures).toEqual([
      { name: "坏.pdf", code: "upload-failed", message: "“坏.pdf”上传失败：磁盘写入失败" },
    ]);
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it("IPC 返回的不是本地资产地址 ⇒ 记失败，不往卡里写假引用", async () => {
    setNative(async () => ({
      url: "https://example.com/x.png",
      resourceRef: "https://example.com/x.png",
      filename: "x.png",
      mimeType: "image/png",
      size: 3,
    }));

    const result = await uploadDataTableFiles([fileOf("x.png", [1, 2, 3], "image/png")], "n1");

    expect(result.refs).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].code).toBe("upload-failed");
    expect(result.failures[0].message).toContain("本地资产地址");
  });

  it("原生桥缺失 ⇒ 单个文件失败可读，不抛出（聚合策略）", async () => {
    delete fakeWindow.lakeNative;

    const result = await uploadDataTableFiles([fileOf("a.txt", [1])], "n1");

    expect(result.refs).toEqual([]);
    expect(result.failures[0].code).toBe("upload-failed");
    expect(result.failures[0].message).toContain("原生桥接未就绪");
  });

  it("空列表返回空结果；noteId 非法是调用方错误（同步抛）", async () => {
    const upload = vi.fn<UploadFn>();
    setNative(upload);

    await expect(uploadDataTableFiles([], "n1")).resolves.toEqual({ refs: [], failures: [] });
    await expect(uploadDataTableFiles([], "")).rejects.toThrow("noteId");
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("剪贴板 / 拖放：只取 files", () => {
  const image = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
  const attachment = new File([new Uint8Array([2])], "b.pdf", { type: "application/pdf" });

  it("clipboard：图片与附件都收，空/缺失返回 []", () => {
    expect(collectClipboardFiles({ clipboardData: { files: [image, attachment] } } as unknown as ClipboardEvent))
      .toEqual([image, attachment]);
    expect(collectClipboardFiles({ clipboardData: { files: [] } } as unknown as ClipboardEvent)).toEqual([]);
    expect(collectClipboardFiles({ clipboardData: null } as unknown as ClipboardEvent)).toEqual([]);
    expect(collectClipboardFiles({} as unknown as ClipboardEvent)).toEqual([]);
  });

  it("drop：只认 dataTransfer.files，不回退 items（文字/网页片段不算文件）", () => {
    expect(collectDropFiles({ dataTransfer: { files: [attachment] } } as unknown as DragEvent)).toEqual([attachment]);
    expect(collectDropFiles({ dataTransfer: null } as unknown as DragEvent)).toEqual([]);
    expect(collectDropFiles({} as unknown as DragEvent)).toEqual([]);
    // 有 items、没有 files ⇒ 仍然是 []
    expect(collectDropFiles({
      dataTransfer: { files: [], items: [{ kind: "file", getAsFile: () => image }] },
    } as unknown as DragEvent)).toEqual([]);
  });
});

describe("pickDataTableFiles：临时 input，取消不悬挂", () => {
  function currentInput(): HTMLInputElement {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("picker 没有挂载 input");
    return input;
  }

  it("取消（cancel 事件）返回 []，并移除 input", async () => {
    const promise = pickDataTableFiles("image/*,.pdf");
    const input = currentInput();
    expect(input.multiple).toBe(true);
    expect(input.accept).toBe("image/*,.pdf");
    expect(input.style.display).toBe("none");

    input.dispatchEvent(new Event("cancel"));

    await expect(promise).resolves.toEqual([]);
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it("选中后返回文件，并移除 input；不传 accept 表示不过滤", async () => {
    const promise = pickDataTableFiles();
    const input = currentInput();
    expect(input.accept).toBe("");
    const picked = new File([new Uint8Array([9])], "picked.txt");
    Object.defineProperty(input, "files", { configurable: true, value: [picked] });

    input.dispatchEvent(new Event("change"));

    await expect(promise).resolves.toEqual([picked]);
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });
});

describe("纯函数：图片判定 / 移除引用", () => {
  const refs: DataTableAssetRef[] = [
    { filename: "1723000000000_aaaaaaaa.png", url: "http://127.0.0.1:19877/n1/1723000000000_aaaaaaaa.png", name: "图.png", size: 1 },
    { filename: "1723000000001_bbbbbbbb.pdf", url: "http://127.0.0.1:19877/n1/1723000000001_bbbbbbbb.pdf", name: "需求.pdf", size: 2 },
    { filename: "1723000000002_cccccccc.bin", url: "http://127.0.0.1:19877/n1/1723000000002_cccccccc.bin", name: "包.zip", size: 3 },
  ];

  it("按磁盘名扩展名判定图片（复用 ASSET_IMAGE_EXTS；大小写不敏感）", () => {
    expect(isDataTableImageRef({ filename: "1723000000000_aaaaaaaa.png" })).toBe(true);
    expect(isDataTableImageRef({ filename: "1723000000000_aaaaaaaa.JPG" })).toBe(true);
    expect(isDataTableImageRef({ filename: "1723000000000_aaaaaaaa.svg" })).toBe(true);
    expect(isDataTableImageRef({ filename: "1723000000001_bbbbbbbb.pdf" })).toBe(false);
    expect(isDataTableImageRef({ filename: "1723000000002_cccccccc.bin" })).toBe(false);
    expect(isDataTableImageRef({ filename: "README" })).toBe(false);
  });

  it("按磁盘名移除引用：不改入参；展示名不是匹配键", () => {
    const removed = removeDataTableAsset(refs, "1723000000001_bbbbbbbb.pdf");
    expect(removed.map((ref) => ref.filename)).toEqual([
      "1723000000000_aaaaaaaa.png",
      "1723000000002_cccccccc.bin",
    ]);
    expect(refs).toHaveLength(3);

    // 传展示名不会误删（匹配键只认 filename）
    expect(removeDataTableAsset(refs, "需求.pdf")).toHaveLength(3);
    expect(removeDataTableAsset(refs, "不存在.txt")).toHaveLength(3);
  });
});
