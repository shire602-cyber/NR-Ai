/**
 * T-562: link previews need absolute og/twitter image URLs plus og:url on every marketing page,
 * and every non-marketing SPA document (sign-in, app, portal, firm) must stay out of search
 * results. Drives the real serveStatic against a temporary build directory.
 */
import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MARKETING_BRAND } from "../../shared/marketing-brand";
import { serveStatic } from "../../server/vite";

const SHELL =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8" />' +
  "<title>Default</title>" +
  '<meta name="description" content="Default" />' +
  `<meta property="og:image" content="${MARKETING_BRAND.origin}/og-image.png" />` +
  '<meta name="twitter:image" content="/og-image.png" />' +
  '</head><body><div id="root"></div></body></html>';

let server: http.Server;
let base = "";
let dist = "";

beforeAll(async () => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), "spa-noindex-"));
  fs.writeFileSync(path.join(dist, "index.html"), SHELL);
  fs.writeFileSync(path.join(dist, "firm.html"), SHELL);
  fs.writeFileSync(path.join(dist, "firm-preloads.json"), JSON.stringify({ catalogs: {} }));
  fs.writeFileSync(
    path.join(dist, "marketing-preloads.json"),
    JSON.stringify({ scripts: [], styles: [] })
  );
  const app = express();
  serveStatic(app, dist);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dist, { recursive: true, force: true });
});

const get = async (p: string) => {
  const res = await fetch(base + p);
  return { res, html: await res.text() };
};
const tag = (html: string, key: string) =>
  new RegExp(`<meta\\s+(?:name|property)="${key}"\\s+content="([^"]*)"`).exec(html)?.[1];

describe("marketing pages carry absolute social tags", () => {
  it.each(["/en/pricing", "/ar"])("%s", async (p) => {
    const { res, html } = await get(p);
    expect(res.status).toBe(200);
    const canonical = /rel="canonical" href="([^"]+)"/.exec(html)![1];
    expect(tag(html, "og:image")).toBe(`${MARKETING_BRAND.origin}/og-image.png`);
    expect(tag(html, "twitter:image")).toBe(`${MARKETING_BRAND.origin}/og-image.png`);
    expect(tag(html, "og:url")).toBe(canonical);
    expect(html.match(/property="og:url"/g)).toHaveLength(1);
    expect(res.headers.get("x-robots-tag")).toBeNull();
    expect(html).not.toMatch(/name="robots"/);
  });
});

describe("app and auth documents are noindex", () => {
  it.each(["/login", "/dashboard", "/portal/anything", "/firm/clients"])("%s", async (p) => {
    const { res, html } = await get(p);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
  });
});

describe("404 documents keep the plain noindex header", () => {
  it.each(["/definitely-not-a-page", "/en/no-such-page"])("%s", async (p) => {
    const { res } = await get(p);
    expect(res.status).toBe(404);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });
});
