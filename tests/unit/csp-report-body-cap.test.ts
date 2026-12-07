import express from "express";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../server/config/logger", () => ({ createLogger: () => logs }));

import { applySecurityMiddleware, CSP_REPORT_MAX_BYTES } from "../../server/middleware/security";

let server: http.Server;
let port = 0;

beforeAll(async () => {
  const app = express();
  applySecurityMiddleware(app);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

/** Raw request so a chunked body (no Content-Length) can be streamed. */
function send(
  contentType: string,
  chunks: Array<string | Buffer>,
  opts: { contentLength?: number } = {}
): Promise<{ status: number; sent: number }> {
  return new Promise((resolve, reject) => {
    let sent = 0;
    let status = 0;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/csp-report",
        method: "POST",
        headers: {
          "content-type": contentType,
          ...(opts.contentLength !== undefined ? { "content-length": opts.contentLength } : {}),
        },
      },
      (res) => {
        status = res.statusCode ?? 0;
        res.resume();
        res.on("end", () => resolve({ status, sent }));
        res.on("error", () => resolve({ status, sent }));
      }
    );
    req.on("error", (err) => {
      // The server closes the socket after the 413; the status was already received.
      if (status) resolve({ status, sent });
      else reject(err);
    });
    void (async () => {
      for (const chunk of chunks) {
        if (req.destroyed) return;
        sent += chunk.length;
        req.write(chunk);
        await new Promise((r) => setTimeout(r, 2));
      }
      req.end();
    })();
  });
}

describe("T-658: /api/csp-report body cap", () => {
  it("accepts a small report of each accepted content type", async () => {
    const body = JSON.stringify({ "csp-report": { "effective-directive": "script-src" } });
    for (const type of ["application/csp-report", "application/reports+json", "application/json"]) {
      const res = await send(type, [body]);
      expect(res.status).toBe(204);
    }
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ directive: "script-src" }),
      "CSP violation reported"
    );
  });

  it("rejects an oversize Content-Length up front", async () => {
    const res = await send("application/csp-report", ["{}"], {
      contentLength: CSP_REPORT_MAX_BYTES + 1,
    });
    expect(res.status).toBe(413);
  });

  it("rejects a chunked body over the cap without reading all of it", async () => {
    // Raw socket: chunked framing, no Content-Length, 4 KB chunks until the server hangs up.
    const result = await new Promise<{ head: string; sent: number }>((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      let head = "";
      let sent = 0;
      const finish = () => resolve({ head, sent });
      sock.on("data", (d) => (head += d.toString("latin1")));
      sock.on("error", finish);
      sock.on("close", finish);
      sock.write(
        "POST /api/csp-report HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n" +
          "Content-Type: application/csp-report\r\n\r\n"
      );
      void (async () => {
        const payload = "a".repeat(4096);
        for (let i = 0; i < 1000 && !sock.destroyed; i++) {
          sock.write(`${(4096).toString(16)}\r\n${payload}\r\n`);
          sent += 4096;
          await new Promise((r) => setTimeout(r, 2));
        }
        sock.end();
      })();
    });
    expect(result.head).toMatch(/^HTTP\/1\.1 413 /);
    // ~4 MB were on offer; the server stopped reading long before that.
    expect(result.sent).toBeLessThan(1024 * 1024);
  });
});
