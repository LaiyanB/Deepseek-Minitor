import { lookup } from "node:dns/promises";
import { connect as tcpConnect } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import { URL } from "node:url";

export interface DiagStep {
  label: string;
  status: "ok" | "fail" | "skip" | "warn";
  detail: string;
  durationMs?: number;
}

export interface DiagResult {
  target: string;
  steps: DiagStep[];
  summary: "ok" | "fail";
  totalDurationMs: number;
}

export async function runDiagnostics(baseUrl: string, apiKey: string): Promise<DiagResult> {
  const steps: DiagStep[] = [];
  const at = (s: DiagStep) => steps.push(s);
  const ws = (_s: DiagStep) => {}; // no-op stream
  return runDiagnosticsImpl(baseUrl, apiKey, at, ws, steps);
}

export async function runDiagnosticsStream(
  baseUrl: string,
  apiKey: string,
  onStep: (step: DiagStep) => void
): Promise<DiagResult> {
  const steps: DiagStep[] = [];
  const at = (s: DiagStep) => { steps.push(s); onStep(s); };
  return runDiagnosticsImpl(baseUrl, apiKey, at, onStep, steps);
}

async function runDiagnosticsImpl(
  baseUrl: string,
  apiKey: string,
  at: (s: DiagStep) => void,
  onStep: (s: DiagStep) => void,
  steps: DiagStep[]
): Promise<DiagResult> {
  const overallStart = performance.now();

  // --- Step 1: URL 格式检查 ---
  let parsed: URL;
  try {
    // Ensure the URL has a protocol — if missing, prepend https://
    const raw = /^https?:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`;
    parsed = new URL(raw);
    if (!/^https?:\/\//i.test(baseUrl)) {
      // User typed ftp:// or other unsupported protocol
      at({ label: "URL 格式检查", status: "fail", detail: `不支持的协议 "${baseUrl.split("://")[0]}://"，仅支持 http 和 https` });
      return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      at({ label: "URL 格式检查", status: "fail", detail: `不支持的协议 "${parsed.protocol}"，仅支持 http 和 https` });
      return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
    }
    at({ label: "URL 格式检查", status: "ok", detail: `${parsed.host}${parsed.pathname}` });
  } catch {
    at({ label: "URL 格式检查", status: "fail", detail: `无法解析 URL "${baseUrl}"，请检查地址格式` });
    return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
  }

  // --- Step 2: DNS 解析 ---
  const dnsStart = performance.now();
  try {
    const addresses = await lookup(parsed.hostname);
    const dnsMs = Math.round(performance.now() - dnsStart);
    at({ label: "DNS 解析", status: "ok", detail: `${parsed.hostname} → ${addresses.address}`, durationMs: dnsMs });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    at({
      label: "DNS 解析",
      status: "fail",
      detail: `域名 "${parsed.hostname}" 解析失败：${msg.includes("ENOTFOUND") ? "域名不存在" : msg}`
    });
    return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;

  // --- Step 3: TCP 连接 ---
  const tcpStart = performance.now();
  try {
    await tcpConnectCheck(parsed.hostname, port, 5000);
    const tcpMs = Math.round(performance.now() - tcpStart);
    at({ label: "TCP 连接", status: "ok", detail: `${parsed.hostname}:${port} 连接成功`, durationMs: tcpMs });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("ECONNREFUSED")) {
      at({ label: "TCP 连接", status: "fail", detail: `${parsed.hostname}:${port} 连接被拒绝，服务未启动或端口错误` });
    } else if (msg.includes("ETIMEDOUT") || msg.includes("timeout")) {
      at({ label: "TCP 连接", status: "fail", detail: `${parsed.hostname}:${port} 连接超时，可能是防火墙或网络问题` });
    } else {
      at({ label: "TCP 连接", status: "fail", detail: `${parsed.hostname}:${port} 连接失败：${msg}` });
    }
    return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
  }

  // --- Step 4: TLS 握手 (仅 HTTPS) ---
  if (parsed.protocol === "https:") {
    const tlsStart = performance.now();
    try {
      const cert = await tlsHandshakeCheck(parsed.hostname, port, 5000);
      const tlsMs = Math.round(performance.now() - tlsStart);
      if (cert) {
        const expired = cert.valid_to && new Date(cert.valid_to) < new Date();
        if (expired) {
          at({ label: "TLS 证书", status: "fail", detail: `证书已于 ${cert.valid_to} 过期`, durationMs: tlsMs });
          return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
        }
        at({ label: "TLS 证书", status: "ok", detail: `证书有效，颁发给 ${cert.subject?.CN ?? parsed.hostname}`, durationMs: tlsMs });
      } else {
        at({ label: "TLS 证书", status: "ok", detail: "连接已建立", durationMs: tlsMs });
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      at({ label: "TLS 证书", status: "fail", detail: `TLS 握手失败：${msg.includes("CERT") ? "证书无效或自签名" : msg}` });
      return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
    }
  } else {
    at({ label: "TLS 证书", status: "skip", detail: "HTTP 连接，无需 TLS" });
  }

  // --- Step 5: HTTP 请求测试（只测服务器能否到达，不需要 API Key） ---
  const basePath = parsed.pathname.replace(/\/+$/, "") || "/";
  const httpStart = performance.now();
  try {
    const { statusCode } = await httpGetCheck(parsed.origin + basePath, 10000);
    const httpMs = Math.round(performance.now() - httpStart);
    if (statusCode && statusCode >= 200 && statusCode < 300) {
      at({ label: "HTTP 响应", status: "ok", detail: `${basePath} → ${statusCode}，服务器正常响应`, durationMs: httpMs });
    } else if (statusCode && statusCode >= 300 && statusCode < 400) {
      at({ label: "HTTP 响应", status: "ok", detail: `${basePath} → ${statusCode}（重定向），服务器可达`, durationMs: httpMs });
    } else if (statusCode === 404) {
      at({ label: "HTTP 响应", status: "warn", detail: `${basePath} → 404 未找到，该路径不存在（但不影响 API 请求）`, durationMs: httpMs });
    } else if (statusCode && statusCode >= 400 && statusCode < 500) {
      at({ label: "HTTP 响应", status: "warn", detail: `${basePath} → ${statusCode}，路径可能不对（但不影响 API 请求）`, durationMs: httpMs });
    } else if (statusCode && statusCode >= 500) {
      at({ label: "HTTP 响应", status: "fail", detail: `${basePath} → ${statusCode} 服务端错误`, durationMs: httpMs });
      return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
    } else if (statusCode === 0) {
      at({ label: "HTTP 响应", status: "fail", detail: "服务器无响应" });
      return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
    } else {
      at({ label: "HTTP 响应", status: "ok", detail: `${basePath} → ${statusCode}，服务器可达` });
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("CERT")) {
      at({ label: "HTTP 响应", status: "fail", detail: "证书验证失败，请检查网络环境或 URL" });
    } else if (msg.includes("timeout")) {
      at({ label: "HTTP 响应", status: "fail", detail: `请求超时，服务器响应过慢或不可达` });
    } else {
      at({ label: "HTTP 响应", status: "fail", detail: `请求失败：${msg}` });
    }
    return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
  }

  // --- Step 6: API Key 验证 ---
  // 代理是透传的，API Key 由客户端自行提供。
  // 仅在用户在提供商配置中填写了 Key 时才验证。
  if (apiKey) {
    const testPath = parsed.pathname.replace(/\/+$/, "") + "/v1/models";
    try {
      const { statusCode } = await httpGetCheck(parsed.origin + testPath, 10000, apiKey);
      if (statusCode === 200) {
        at({ label: "API Key 验证", status: "ok", detail: "配置的 API Key 有效" });
      } else if (statusCode === 401 || statusCode === 403) {
        at({ label: "API Key 验证", status: "fail", detail: `配置的 API Key 无效（返回 ${statusCode}），请检查密钥` });
        return { target: baseUrl, steps, summary: "fail", totalDurationMs: Math.round(performance.now() - overallStart) };
      } else {
        at({ label: "API Key 验证", status: "ok", detail: `API Key 通过（返回 ${statusCode}）` });
      }
    } catch {
      at({ label: "API Key 验证", status: "skip", detail: "无法验证（服务未完全响应）" });
    }
  } else {
    at({ label: "API Key 验证", status: "skip", detail: "代理模式无需 API Key，由客户端自行提供" });
  }

  return { target: baseUrl, steps, summary: "ok", totalDurationMs: Math.round(performance.now() - overallStart) };
}

function tcpConnectCheck(host: string, port: number, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = tcpConnect(port, host, () => {
      sock.destroy();
      resolve();
    });
    sock.once("error", (err) => {
      sock.destroy();
      reject(err);
    });
    sock.setTimeout(timeout, () => {
      sock.destroy();
      reject(new Error("timeout"));
    });
  });
}

function tlsHandshakeCheck(host: string, port: number, timeout: number): Promise<PeerCertificate | null> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(port, host, { servername: host, rejectUnauthorized: false }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      socket.destroy();
      resolve(cert);
    });
    socket.once("error", (err) => {
      socket.destroy();
      reject(err);
    });
    socket.setTimeout(timeout, () => {
      socket.destroy();
      reject(new Error("timeout"));
    });
  });
}

function httpGetCheck(url: string, timeout: number, apiKey?: string): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith("https") ? httpsRequest : httpRequest;
    const req = transport(
      url,
      {
        method: "GET",
        headers: {
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          "user-agent": "DeepSeek-Usage-Monitor/1.0"
        },
        rejectUnauthorized: true,
        timeout
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0 }));
      }
    );
    req.once("error", reject);
    req.once("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.end();
  });
}
