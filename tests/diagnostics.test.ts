import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDiagnostics } from "../src/main/core/diagnostics";

async function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function close(server?: Server): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("runDiagnostics", () => {
  let server: Server | undefined;

  afterEach(async () => {
    await close(server);
  });

  it("returns fail on malformed URL", async () => {
    const result = await runDiagnostics("not a url", "");
    expect(result.summary).toBe("fail");
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].label).toBe("URL 格式检查");
    expect(result.steps.length).toBe(1);
  });

  it("returns fail on unsupported protocol", async () => {
    const result = await runDiagnostics("ftp://api.deepseek.com", "");
    expect(result.summary).toBe("fail");
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].detail).toContain("协议");
  });

  it("returns fail on non-existent domain", async () => {
    const result = await runDiagnostics("https://thisshouldneverexist.example.com", "");
    expect(result.summary).toBe("fail");
    const dnsStep = result.steps.find((s) => s.label === "DNS 解析");
    expect(dnsStep).toBeDefined();
    expect(dnsStep!.status).toBe("fail");
  });

  it("reports ok for a local server that returns 200", async () => {
    server = createServer((_req, res) => {
      // Respond to GET /v1/models
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "test-model" }] }));
    });
    const port = await listen(server);
    const result = await runDiagnostics(`http://127.0.0.1:${port}`, "");

    expect(result.summary).toBe("ok");
    // URL check, DNS, TCP, TLS skip, HTTP, API Key skip
    expect(result.steps.length).toBeGreaterThanOrEqual(5);

    const urlStep = result.steps.find((s) => s.label === "URL 格式检查");
    expect(urlStep?.status).toBe("ok");

    const dnsStep = result.steps.find((s) => s.label === "DNS 解析");
    expect(dnsStep?.status).toBe("ok");

    const tcpStep = result.steps.find((s) => s.label === "TCP 连接");
    expect(tcpStep?.status).toBe("ok");

    const tlsStep = result.steps.find((s) => s.label === "TLS 证书");
    expect(tlsStep?.status).toBe("skip");

    const httpStep = result.steps.find((s) => s.label === "HTTP 响应");
    expect(httpStep?.status).toBe("ok");

    const keyStep = result.steps.find((s) => s.label === "API Key 验证");
    expect(keyStep?.status).toBe("skip");
  });

  it("flags 401 as API Key problem when API Key is provided", async () => {
    server = createServer((req, res) => {
      // GET /v1/models with bad key → 401
      if (req.method === "GET" && req.url?.includes("/v1/models")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      } else {
        // Root path responds fine
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      }
    });
    const port = await listen(server);
    const result = await runDiagnostics(`http://127.0.0.1:${port}`, "sk-bad-key");

    const keyStep = result.steps.find((s) => s.label === "API Key 验证");
    expect(keyStep).toBeDefined();
    expect(keyStep!.status).toBe("fail");
    expect(keyStep!.detail).toContain("无效");
  });

  it("stops early when DNS resolution fails", async () => {
    const result = await runDiagnostics("https://nosuchdomain-xyz-999999.bad", "");
    // Should stop after DNS step
    const dnsStep = result.steps.find((s) => s.label === "DNS 解析");
    expect(dnsStep?.status).toBe("fail");
    // No later steps
    expect(result.steps.length).toBeLessThan(4);
  });
});
