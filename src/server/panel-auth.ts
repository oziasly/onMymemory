/**
 * 面板路由的鉴权判定（纯函数，便于单测）。
 *
 * 威胁模型：
 * - 面板能读到全库正文，写接口能改库（批准合并/冲突/过程）；
 * - DSH 可能被反代或隧道暴露到公网，而反代过来的请求源地址是回环。
 *
 * 因此：
 * - 读：配置了 token 就强制 token；没配置时只允许"看起来本机"的请求
 *   （回环地址且没有转发头），否则要求先配 token。
 * - 写：没有 token 时只有本机请求可以写；一旦配置了 token，任何来源都必须带；
 *   同时校验 Origin / Sec-Fetch-Site / Content-Type，挡掉跨站表单与 JSON CSRF。
 *
 * 这是"最小可用"的边界，不替代宿主的登录体系；公网部署仍应同时开启宿主访问密码。
 */

import { createHash, timingSafeEqual } from "node:crypto";

export type PanelRequest = {
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  method?: string;
};

export type AuthOptions = {
  /** 配置的访问令牌；空/未配置表示"仅本机可写、远程只读不了"。 */
  token?: string;
  /** 未配置 token 时是否允许本机写（默认 true，保持本地面板可用）。 */
  allowLocalWrites?: boolean;
};

export type AuthFailure = { ok: false; status: number; error: string; hint?: string };
export type AuthResult = { ok: true } | AuthFailure;

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const FORWARDED_HEADERS = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"];

function header(req: PanelRequest, name: string): string | null {
  const headers = req.headers ?? {};
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
    return null;
  }
  return null;
}

function safeEqual(left: string, right: string): boolean {
  // 先哈希再比较，长度恒为 32 字节，避免 timingSafeEqual 对长度不等直接抛错。
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/** token 优先读请求头，其次读 query（兼容"打开快照链接"的场景）。 */
export function requestToken(req: PanelRequest, url: string | undefined): string | null {
  const fromHeader = header(req, "x-nexus-token");
  if (fromHeader) return fromHeader;
  try {
    return new URL(url ?? "/", "http://localhost").searchParams.get("token");
  } catch {
    return null;
  }
}

export function hasForwardedHeaders(req: PanelRequest): boolean {
  return FORWARDED_HEADERS.some((name) => Boolean(header(req, name)));
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return Boolean(address && LOCAL_ADDRESSES.has(address));
}

/**
 * "看起来是本机"：回环地址且没有转发头。
 *
 * 反代/隧道会把远程请求伪装成回环，所以转发头必须视为远程；这也是为什么
 * 公网部署仍要显式配 token，而不能只依赖这个判断。
 */
export function isLocalRequest(req: PanelRequest): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress) || hasForwardedHeaders(req)) return false;
  // 防 DNS rebinding：远程页面可以把域名解析到 127.0.0.1，此时 socket 也是回环。
  // 无 token 的本机例外只认回环 Host（localhost / 127.0.0.1 / [::1]）。
  const host = (header(req, "host") ?? "").toLowerCase();
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
}

export function sameOrigin(origin: string | null, host: string | null): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function configuredToken(options: AuthOptions): string | undefined {
  const token = options.token?.trim();
  return token ? token : undefined;
}

function deny(status: number, error: string, hint?: string): AuthFailure {
  return { ok: false, status, error, ...(hint ? { hint } : {}) };
}

/** 读接口：token 优先；未配置 token 时只放行本机请求。 */
export function checkReadAuth(req: PanelRequest, url: string | undefined, options: AuthOptions = {}): AuthResult {
  const token = configuredToken(options);
  if (token) {
    const provided = requestToken(req, url);
    return provided && safeEqual(provided, token)
      ? { ok: true }
      : deny(403, "forbidden", "需要在请求头 x-nexus-token 或 ?token= 中提供面板令牌");
  }
  if (isLocalRequest(req)) return { ok: true };
  return deny(403, "remote read requires reportToken", "公网访问请在插件配置里设置 reportToken");
}

/** 写接口：方法/内容类型/来源 + token（或本机例外）。 */
export function checkWriteAuth(req: PanelRequest, url: string | undefined, options: AuthOptions = {}): AuthResult {
  if (req.method && req.method.toUpperCase() !== "POST") {
    return deny(405, "POST required");
  }

  const contentType = header(req, "content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return deny(415, "content-type must be application/json");
  }

  const origin = header(req, "origin");
  // 反代可能改写 Host，但通常保留 X-Forwarded-Host；两者任一匹配即可。
  const effectiveHost = header(req, "x-forwarded-host") ?? header(req, "host");
  if (origin && !sameOrigin(origin, effectiveHost)) {
    return deny(403, "cross-origin write rejected", "Origin 与 Host 不一致");
  }
  if ((header(req, "sec-fetch-site") ?? "").toLowerCase() === "cross-site") {
    return deny(403, "cross-site write rejected");
  }

  const token = configuredToken(options);
  if (token) {
    const provided = requestToken(req, url);
    return provided && safeEqual(provided, token)
      ? { ok: true }
      : deny(403, "forbidden", "写操作需要面板令牌（x-nexus-token 请求头）");
  }

  if (options.allowLocalWrites !== false && isLocalRequest(req)) return { ok: true };
  return deny(403, "writes require reportToken", "公网/反代部署请设置 reportToken 后再裁决");
}
