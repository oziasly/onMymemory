import { describe, expect, it } from "vitest";
import {
  checkReadAuth,
  checkWriteAuth,
  isLocalRequest,
  requestToken,
  sameOrigin,
  type PanelRequest
} from "../src/server/panel-auth.js";

function req(overrides: Partial<PanelRequest> = {}): PanelRequest {
  return {
    method: "GET",
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3080" },
    ...overrides
  };
}

const POST_HEADERS = {
  host: "127.0.0.1:3080",
  "content-type": "application/json"
};

describe("panel auth locality", () => {
  it("回环且无转发头 = 本机", () => {
    expect(isLocalRequest(req())).toBe(true);
  });

  it("转发头出现即视为远程（反代/隧道）", () => {
    expect(
      isLocalRequest(req({ headers: { "x-forwarded-for": "203.0.113.9", host: "memory.example.com" } }))
    ).toBe(false);
  });

  it("非回环地址不是本机", () => {
    expect(isLocalRequest(req({ socket: { remoteAddress: "203.0.113.9" } }))).toBe(false);
  });

  it("回环 socket + 公网 Host 视为远程（防 DNS rebinding）", () => {
    expect(isLocalRequest(req({ headers: { host: "evil.example.com" } }))).toBe(false);
  });
});

describe("read auth", () => {
  it("本机无 token 可读", () => {
    expect(checkReadAuth(req(), "/nexus/stats").ok).toBe(true);
  });

  it("远程无 token 拒绝，并要求配置 reportToken", () => {
    const result = checkReadAuth(req({ socket: { remoteAddress: "203.0.113.9" } }), "/nexus/stats");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.hint).toContain("reportToken");
    }
  });

  it("配置 token 后，远程带正确 header 可读", () => {
    const request = req({
      socket: { remoteAddress: "203.0.113.9" },
      headers: { "x-nexus-token": "s3cret-token", host: "memory.example.com" }
    });
    expect(checkReadAuth(request, "/nexus/stats", { token: "s3cret-token" }).ok).toBe(true);
  });

  it("配置 token 后，错误 token 即使本机也拒绝", () => {
    const request = req({ headers: { "x-nexus-token": "wrong", host: "127.0.0.1:3080" } });
    expect(checkReadAuth(request, "/nexus/stats", { token: "s3cret-token" }).ok).toBe(false);
  });

  it("query token 兼容打开快照链接", () => {
    const request = req({ headers: { host: "127.0.0.1:3080" } });
    expect(checkReadAuth(request, "/nexus/report?token=s3cret-token", { token: "s3cret-token" }).ok).toBe(true);
    expect(requestToken(request, "/nexus/report?token=abc")).toBe("abc");
  });
});

describe("write auth", () => {
  it("本机无 token 允许写（保持本地可用）", () => {
    const request = req({ method: "POST", headers: { ...POST_HEADERS } });
    expect(checkWriteAuth(request, "/nexus/api/decide").ok).toBe(true);
  });

  it("远程无 token 拒绝写", () => {
    const request = req({
      method: "POST",
      socket: { remoteAddress: "203.0.113.9" },
      headers: { ...POST_HEADERS }
    });
    expect(checkWriteAuth(request, "/nexus/api/decide").ok).toBe(false);
  });

  it("远程带 token 可写", () => {
    const request = req({
      method: "POST",
      socket: { remoteAddress: "203.0.113.9" },
      headers: { ...POST_HEADERS, "x-nexus-token": "s3cret-token" }
    });
    expect(checkWriteAuth(request, "/nexus/api/decide", { token: "s3cret-token" }).ok).toBe(true);
  });

  it("跨站 Origin 被拒绝", () => {
    const request = req({
      method: "POST",
      headers: { ...POST_HEADERS, origin: "https://evil.example" }
    });
    const result = checkWriteAuth(request, "/nexus/api/decide");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(403);
  });

  it("同源 Origin 放行", () => {
    const request = req({
      method: "POST",
      headers: { ...POST_HEADERS, origin: "http://127.0.0.1:3080" }
    });
    expect(checkWriteAuth(request, "/nexus/api/decide").ok).toBe(true);
  });

  it("Sec-Fetch-Site: cross-site 被拒绝", () => {
    const request = req({
      method: "POST",
      headers: { ...POST_HEADERS, "sec-fetch-site": "cross-site" }
    });
    expect(checkWriteAuth(request, "/nexus/api/decide").ok).toBe(false);
  });

  it("非 JSON 内容类型被拒绝（挡表单 CSRF）", () => {
    const request = req({
      method: "POST",
      headers: { host: "127.0.0.1:3080", "content-type": "application/x-www-form-urlencoded" }
    });
    const result = checkWriteAuth(request, "/nexus/api/decide");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(415);
  });

  it("非 POST 被拒绝", () => {
    const request = req({ method: "GET", headers: { ...POST_HEADERS } });
    const result = checkWriteAuth(request, "/nexus/api/decide");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(405);
  });

  it("禁止本机写时可关闭例外", () => {
    const request = req({ method: "POST", headers: { ...POST_HEADERS } });
    expect(checkWriteAuth(request, "/nexus/api/decide", { allowLocalWrites: false }).ok).toBe(false);
  });
});

describe("sameOrigin", () => {
  it("协议不同但 host 相同也算同源请求（反代 https → http）", () => {
    expect(sameOrigin("https://memory.example.com", "memory.example.com")).toBe(true);
  });

  it("host 不同或非法 Origin 不算同源", () => {
    expect(sameOrigin("https://evil.example", "memory.example.com")).toBe(false);
    expect(sameOrigin("not a url", "memory.example.com")).toBe(false);
  });
});
