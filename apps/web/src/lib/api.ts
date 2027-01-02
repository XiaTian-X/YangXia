import { siteKey, sitePath } from "./site.ts";
// 养夏网页端统一 API 客户端：自动携带 HttpOnly Cookie 与 X-YangXia-CSRF: 1，内置 SSE 流式解析与 AbortSignal 取消。

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// 一份页面只绑定一次。失效后必须重新载入整个页面，旧闭包不能借用新登录。
const lifetime = new AbortController();
let session = "";
export function bindSession(id: string) {
  lifetime.signal.throwIfAborted();
  if (!id || (session && session !== id)) throw new Error("请刷新后核对登录身份");
  session = id;
}
export function abandonPage() {
  lifetime.abort();
}
const identityEvent = siteKey("yangxia-identity-change");
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(identityEvent) : null;
export function notifyOtherTabs() {
  channel?.postMessage(null);
  try { localStorage.setItem(identityEvent, String(Date.now()) + Math.random()); } catch { /* 无存储时仍核对请求头和页面恢复 */ }
}
export function onIdentityChange(fn: () => void) {
  const storage = (e: StorageEvent) => { if (e.key === identityEvent) fn(); };
  channel?.addEventListener("message", fn);
  window.addEventListener("storage", storage);
  window.addEventListener(identityEvent, fn);
  return () => {
    channel?.removeEventListener("message", fn);
    window.removeEventListener("storage", storage);
    window.removeEventListener(identityEvent, fn);
  };
}
function checkResponse(res: Response, code?: string) {
  lifetime.signal.throwIfAborted();
  if (session && (res.status === 401 || (code === "SESSION_CHANGED" || code === "GRANT_CHANGED"))) {
    window.dispatchEvent(new Event(identityEvent));
    throw new Error("登录身份已变化，请重新进入");
  }
}
function request(path: string, headers: Headers, init: RequestInit, signal?: AbortSignal) {
  if (session) headers.set("X-YangXia-Session", session);
  return fetch(sitePath(path), { ...init, headers, credentials: "include", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal });
}

export async function apiRequest<T = any>(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    formData?: FormData;
    voice?: { wav: Blob; previewId: string };
    shortPack?: { data: Blob; previewId: string };
    signal?: AbortSignal;
    blob?: boolean;
    grantId?: string;
  } = {},
): Promise<T> {
  const method = (opts.method ?? "GET").toUpperCase();
  const headers = new Headers();
  headers.set("X-YangXia-Recovery", "1");
  if (opts.grantId) headers.set("X-YangXia-Grant", opts.grantId);
  if (method !== "GET" && method !== "HEAD") {
    headers.set("X-YangXia-CSRF", "1");
  }
  let body: BodyInit | undefined;
  if (opts.shortPack) {
    headers.set("Content-Type", "application/octet-stream");
    headers.set("X-YangXia-Preview", opts.shortPack.previewId);
    body = opts.shortPack.data;
  } else if (opts.voice) {
    headers.set("Content-Type", "audio/wav");
    headers.set("X-YangXia-Preview", opts.voice.previewId);
    body = opts.voice.wav;
  } else if (opts.formData) {
    body = opts.formData;
  } else if (opts.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.body);
  }

  // 等待准备请求时不可无限卡在“读取中”。写入超时由办理页引导先核对结果。
  const preparation = /^\/api\/(?:intake\/|profiles\/[^/]+\/entry-preparation)/.test(path);
  const res = await request(path, headers, { method, body, ...(opts.voice || opts.shortPack ? { redirect: "error" } : {}) }, opts.signal ?? (preparation ? AbortSignal.timeout(20000) : undefined));
  checkResponse(res);
  if (opts.blob && res.ok) {
    const result = await res.blob();
    lifetime.signal.throwIfAborted();
    return result as T;
  }
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("application/json") ? await res.json() : await res.text();
  checkResponse(res, data?.code);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof data === "object" && data?.code ? String(data.code) : "HTTP_ERROR",
      typeof data === "object" && data?.message ? String(data.message) : `请求失败 (${res.status})`,
      typeof data === "object" ? data?.details : undefined,
    );
  }
  return data as T;
}

export interface SseEvent {
  event: string;
  data: any;
}

/** 通过 fetch + ReadableStream 消费 POST SSE 流（原生支持 CSRF Header、Cookie 与 AbortController 停止）。 */
export async function streamSsePost(
  path: string,
  payload: unknown,
  onEvent: (ev: SseEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await request(path, new Headers({
    "Content-Type": "application/json", "X-YangXia-CSRF": "1", Accept: "text/event-stream",
  }), { method: "POST", body: JSON.stringify(payload) }, signal);
  checkResponse(res);
  if (!res.ok) {
    let err: any = null;
    try {
      err = await res.json();
    } catch {
      /* ignore */
    }
    checkResponse(res, err?.code);
    throw new ApiError(res.status, err?.code ?? "SSE_ERROR", err?.message ?? `对话请求失败 (${res.status})`, err?.details);
  }

  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buf = "";

  const flushBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let event = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    try {
      onEvent({ event, data: JSON.parse(dataLines.join("\n")) });
    } catch {
      onEvent({ event, data: dataLines.join("\n") });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (block) flushBlock(block);
    }
  }
  if (buf.trim()) flushBlock(buf.trim());
}

/** 从 ApiError 提取清晰可读的中文错误列表。 */
export function formatApiError(err: unknown): string {
  if (err instanceof ApiError) {
    const d = err.details as { issues?: { level?: string; path?: string; message?: string }[] } | undefined;
    // 缺确认的：话里已经写了缺哪几条，不再列一遍
    if (err.code !== "CONSENT_REQUIRED" && Array.isArray(d?.issues) && d.issues.length) {
      const lines = d.issues
        .filter((i) => i.level !== "warning")
        .slice(0, 6)
        .map((i) => `• ${i.message ?? ""}`);
      if (lines.length) return `${err.message}\n${[...new Set(lines)].join("\n")}`;
    }
    return err.message;
  }
  if (err instanceof DOMException && err.name==="TimeoutError") return "服务响应超时，请检查网络后重新核对。";
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message))
    return "未能连接到服务，请检查网络。";
  return err instanceof Error ? err.message : "操作失败，请稍后重试";
}
