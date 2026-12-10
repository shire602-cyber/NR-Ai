/**
 * Behaviour tests for startup caching of index.html and precompressed .br asset paths
 * in serveStatic (server/vite.ts).
 */
import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serveStatic } from "../../server/vite";

const ORIGINAL_SHELL =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8" />' +
  '<title>Original Shell</title></head><body><div id="root">original</div></body></html>';

const EXPECTED_NOINDEX_SHELL =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8" />' +
  "<title>Original Shell</title>" +
  '    <meta name="robots" content="noindex, nofollow" />\n  </head>' +
  '<body><div id="root">original</div></body></html>';

const APP_JS_PLAIN = "console.log('app-plain');\n";
const APP_JS_BR = zlib.brotliCompressSync(Buffer.from("console.log('app-br');\n"));
const PLAIN_JS = "console.log('plain-only');\n";
const DEEP_JS_PLAIN = "console.log('deep-plain');\n";
const DEEP_JS_BR = zlib.brotliCompressSync(Buffer.from("console.log('deep-br');\n"));

interface TestServer {
  base: string;
  dist: string;
  close: () => Promise<void>;
}

async function startStaticServer(setup: (dist: string) => void): Promise<TestServer> {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "speed-static-files-"));
  setup(dist);
  const app = express();
  expect(() => serveStatic(app, dist)).not.toThrow();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    base,
    dist,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dist, { recursive: true, force: true });
    },
  };
}

/**
 * Raw HTTP GET via node:http so Content-Encoding: br responses are not auto-decompressed
 * and tests can assert the exact .br bytes on the wire.
 */
function rawGet(
  url: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

describe("startup cache of index.html", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer((dist) => {
      fs.writeFileSync(path.join(dist, "index.html"), ORIGINAL_SHELL);
    });
  });

  afterAll(async () => {
    await srv.close();
  });

  it("serves the original noindex shell after index.html is overwritten and deleted", async () => {
    fs.writeFileSync(
      path.join(srv.dist, "index.html"),
      "<!doctype html><html><head></head><body>MUTATED</body></html>"
    );

    const afterOverwrite = await fetch(`${srv.base}/dashboard`);
    const htmlAfterOverwrite = await afterOverwrite.text();
    expect(afterOverwrite.status).toBe(200);
    expect(afterOverwrite.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(htmlAfterOverwrite).toBe(EXPECTED_NOINDEX_SHELL);
    expect(htmlAfterOverwrite).toContain('<meta name="robots" content="noindex, nofollow" />');

    fs.unlinkSync(path.join(srv.dist, "index.html"));

    const afterDelete = await fetch(`${srv.base}/dashboard`);
    const htmlAfterDelete = await afterDelete.text();
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(htmlAfterDelete).toBe(EXPECTED_NOINDEX_SHELL);
    expect(htmlAfterDelete).toContain('<meta name="robots" content="noindex, nofollow" />');
  });
});

describe("disk is not read per request", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer((dist) => {
      fs.writeFileSync(path.join(dist, "index.html"), ORIGINAL_SHELL);
      const assetsDir = path.join(dist, "assets");
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(assetsDir, "app.js"), APP_JS_PLAIN);
      fs.writeFileSync(path.join(assetsDir, "app.js.br"), APP_JS_BR);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await srv.close();
  });

  it("avoids fs.readFileSync for index.html and fs.existsSync for .br on requests", async () => {
    const readFileSyncSpy = vi.spyOn(fs, "readFileSync");
    const existsSyncSpy = vi.spyOn(fs, "existsSync");

    const pageRes = await fetch(`${srv.base}/dashboard`);
    const pageHtml = await pageRes.text();
    expect(pageRes.status).toBe(200);
    expect(pageHtml).toBe(EXPECTED_NOINDEX_SHELL);

    const assetRes = await rawGet(`${srv.base}/assets/app.js`, { "accept-encoding": "gzip, br" });
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers["content-encoding"]).toBe("br");
    expect(assetRes.body.equals(APP_JS_BR)).toBe(true);

    const indexReads = readFileSyncSpy.mock.calls.filter(([filePath]) =>
      String(filePath).endsWith("index.html")
    );
    const brExistsChecks = existsSyncSpy.mock.calls.filter(([filePath]) =>
      String(filePath).endsWith(".br")
    );

    expect(indexReads).toEqual([]);
    expect(brExistsChecks).toEqual([]);
  });
});

describe("brotli assets are still served", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer((dist) => {
      fs.writeFileSync(path.join(dist, "index.html"), ORIGINAL_SHELL);
      const assetsDir = path.join(dist, "assets");
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(assetsDir, "app.js"), APP_JS_PLAIN);
      fs.writeFileSync(path.join(assetsDir, "app.js.br"), APP_JS_BR);
      fs.writeFileSync(path.join(assetsDir, "plain.js"), PLAIN_JS);
    });
  });

  afterAll(async () => {
    await srv.close();
  });

  it("serves precompressed .br bytes with expected headers for /assets/app.js", async () => {
    const res = await rawGet(`${srv.base}/assets/app.js`, { "accept-encoding": "gzip, br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(res.body.equals(APP_JS_BR)).toBe(true);
  });

  it("serves plain.js without content-encoding br when no .br sibling exists", async () => {
    const res = await rawGet(`${srv.base}/assets/plain.js`, { "accept-encoding": "gzip, br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.toString("utf-8")).toBe(PLAIN_JS);
  });
});

describe("nested .br files and path traversal protection", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer((dist) => {
      fs.writeFileSync(path.join(dist, "index.html"), ORIGINAL_SHELL);
      fs.writeFileSync(
        path.join(dist, "index.html.br"),
        zlib.brotliCompressSync(Buffer.from(ORIGINAL_SHELL))
      );
      fs.writeFileSync(path.join(dist, "escape.js"), "console.log('escape');\n");
      fs.writeFileSync(
        path.join(dist, "escape.js.br"),
        zlib.brotliCompressSync(Buffer.from("console.log('escape-br');\n"))
      );
      const subDir = path.join(dist, "assets", "sub");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "deep.js"), DEEP_JS_PLAIN);
      fs.writeFileSync(path.join(subDir, "deep.js.br"), DEEP_JS_BR);
    });
  });

  afterAll(async () => {
    await srv.close();
  });

  it("serves nested .br files under assets/sub/", async () => {
    const res = await rawGet(`${srv.base}/assets/sub/deep.js`, { "accept-encoding": "gzip, br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(res.body.equals(DEEP_JS_BR)).toBe(true);
  });

  it("refuses path traversal attempts with accept-encoding br", async () => {
    const htmlTraversal = await rawGet(`${srv.base}/assets/..%2Findex.html`, {
      "accept-encoding": "gzip, br",
    });
    expect(htmlTraversal.headers["content-encoding"]).toBeUndefined();

    const jsTraversal = await rawGet(`${srv.base}/assets/..%2Fescape.js`, {
      "accept-encoding": "gzip, br",
    });
    expect(jsTraversal.headers["content-encoding"]).toBeUndefined();
  });
});

describe("missing index.html at startup", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer(() => {
      // Intentionally leave dist without index.html.
    });
  });

  afterAll(async () => {
    await srv.close();
  });

  it("does not throw at startup and returns 404 without a shell for GET /dashboard", async () => {
    const res = await fetch(`${srv.base}/dashboard`);
    const body = await res.text();
    expect(res.status).toBe(404);
    expect(body).not.toContain('<div id="root">');
  });
});

describe("missing assets folder at startup", () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await startStaticServer((dist) => {
      fs.writeFileSync(path.join(dist, "index.html"), ORIGINAL_SHELL);
    });
  });

  afterAll(async () => {
    await srv.close();
  });

  it("does not throw at startup and returns 404 (not 500) for /assets/x.js with br", async () => {
    const res = await rawGet(`${srv.base}/assets/x.js`, { "accept-encoding": "gzip, br" });
    expect(res.status).toBe(404);
    expect(res.headers["content-encoding"]).toBeUndefined();
  });
});
