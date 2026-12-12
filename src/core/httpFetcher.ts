/**
 * HTTP 拉取注入点（lake-core，V5 Phase 2）。
 * ResourceRepository 不再直接依赖 electron net；桌面默认实现 =
 * electron/httpFetcher.ts（node:http/https + 连接层钉死已校验 DNS 地址，修复 SSRF TOCTOU）。
 * 移动端可实现为 RN fetch / WebView 拉取，接口与平台无关。
 */

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** 响应体流（分块 Uint8Array）。 */
  body: AsyncIterable<Uint8Array>;
  /** 主动终止连接（超时 / 超过体积上限时调用）。 */
  abort(): void;
}

export interface HttpFetchOptions {
  /** 连接 / 响应头的单次尝试预算（多地址故障转移在每个地址内部受它约束）。 */
  timeoutMs: number;
  maxRedirects: number;
  userAgent: string;
  referer?: string;
  /**
   * 响应体「无新字节」的最大间隔（默认 = timeoutMs）。
   * 大文件（如 10MB 动图）在慢速 CDN 上持续有数据时不该被总时长砍掉；
   * 真正的挂起（body 停滞）仍按这个间隔中止。
   */
  bodyIdleTimeoutMs?: number;
  /**
   * 响应体的**硬上限**（默认 = timeoutMs，保持旧语义）。调用方对大文件可放宽到分钟级；
   * 不设上限会让半死连接把下载拖到无限长。
   */
  bodyTimeoutMs?: number;
}

export interface HttpFetcher {
  /** 逐跳 SSRF 校验 + 手动重定向循环（连接层钉死已校验地址），返回最终响应。 */
  fetch(url: string, options: HttpFetchOptions): Promise<HttpResponse>;
}
