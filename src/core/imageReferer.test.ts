import { describe, expect, it } from "vitest";
import { imageRefererCandidates, refererForImageUrl } from "./imageReferer";

describe("refererForImageUrl（261209 少数派粘贴图片 403）", () => {
  it("候选按「站点根 → 图片域名 origin」排序，同域去重", () => {
    expect(imageRefererCandidates("https://cdnfile.sspai.com/a.png"))
      .toEqual(["https://sspai.com/", "https://cdnfile.sspai.com/"]);
    expect(imageRefererCandidates("https://sspai.com/a.png")).toEqual(["https://sspai.com/"]);
    expect(imageRefererCandidates("http://127.0.0.1:19876/a.png")).toEqual([]);
  });
  it("微信公众号图片（qpic.cn）：文章页 Referer 优先（站点根会给 140×140 占位图）", () => {
    const url = "https://mmbiz.qpic.cn/mmbiz_jpg/abc123/640?wx_fmt=jpeg&watermark=1&tp=webp";
    // 只给文章页这一档（qpic.cn 的站点根/origin 会触发 200 占位图；之后由调用方退回「不带 Referer」）
    expect(imageRefererCandidates(url)).toEqual(["https://mp.weixin.qq.com/"]);
    expect(refererForImageUrl(url)).toBe("https://mp.weixin.qq.com/");
    // 其它子域同样走覆盖
    expect(imageRefererCandidates("https://mmbiz.qpic.cn/sz_mmbiz_png/xyz/0")[0]).toBe("https://mp.weixin.qq.com/");
  });

  it("CDN 子域 → 站点根（实测 cdnfile.sspai.com 要 Referer）", () => {
    expect(refererForImageUrl("https://cdnfile.sspai.com/2026/6/30/article/a.png?imageMogr2/format/webp"))
      .toBe("https://sspai.com/");
    expect(refererForImageUrl("https://rssfile.sspai.com/a.jpg")).toBe("https://sspai.com/");
  });

  it("裸站点、www、多级子域都归到 eTLD+1", () => {
    expect(refererForImageUrl("https://sspai.com/a.png")).toBe("https://sspai.com/");
    expect(refererForImageUrl("https://www.example.com/a.png")).toBe("https://example.com/");
    expect(refererForImageUrl("http://pic1.zhimg.com/v2-abc.jpg")).toBe("http://zhimg.com/");
  });

  it("两级后缀（co.uk / com.cn）保留三段", () => {
    expect(refererForImageUrl("https://img.news.bbc.co.uk/a.jpg")).toBe("https://bbc.co.uk/");
    expect(refererForImageUrl("https://cdn.example.com.cn/a.png")).toBe("https://example.com.cn/");
  });

  it("IP / localhost / 无主机名 / 非 http(s) → null（调用方退回无 Referer）", () => {
    expect(refererForImageUrl("http://127.0.0.1:19876/a.png")).toBeNull();
    expect(refererForImageUrl("http://localhost/a.png")).toBeNull();
    expect(refererForImageUrl("https://[::1]/a.png")).toBeNull();
    expect(refererForImageUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(refererForImageUrl("file:///tmp/a.png")).toBeNull();
    expect(refererForImageUrl("not a url")).toBeNull();
  });

  it("端口随站点保留", () => {
    expect(refererForImageUrl("http://cdn.example.com:8080/a.png")).toBe("http://example.com:8080/");
  });
});
