/**
 * T-357: web push is sent through safeOutboundFetch, so a push endpoint that resolves to a
 * public address at subscribe time and to an internal one at send time is never contacted.
 * The guard's test hook treats 127.0.0.1 as "public" and 169.254.169.254 as internal.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import webpush from "web-push";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const storageMock = vi.hoisted(() => ({
  getNotificationPreferences: vi.fn(),
  getPushSubscriptionsByUserId: vi.fn(),
  deactivatePushSubscription: vi.fn(),
}));
vi.mock("../../server/storage", () => ({ storage: storageMock }));

import { sendPushNotification } from "../../server/services/push-notification.service";
import { __setOutboundGuardForTests } from "../../server/services/url-guard";

let server: http.Server;
let port = 0;
let respondWith = 201;
const seen: Array<{ host?: string; path?: string }> = [];

function makeSub(id: string, host: string) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    id,
    isActive: true,
    endpoint: `http://${host}:${port}/push/${id}`,
    p256dhKey: ecdh.getPublicKey().toString("base64url"),
    authKey: crypto.randomBytes(16).toString("base64url"),
  };
}

beforeAll(async () => {
  const keys = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  server = http.createServer((req, res) => {
    seen.push({ host: req.headers.host, path: req.url });
    req.resume();
    res.writeHead(respondWith);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  respondWith = 201;
  storageMock.getNotificationPreferences.mockResolvedValue(null);
  storageMock.deactivatePushSubscription.mockResolvedValue(undefined);
});

afterEach(() => {
  __setOutboundGuardForTests(null);
  seen.length = 0;
  vi.clearAllMocks();
});

const isBlocked = (ip: string) => ip === "169.254.169.254";
const payload = { title: "t", body: "b" };

describe("T-357 push send uses the pinned outbound fetch", () => {
  it("does not connect when the host rebinds to a link-local address at send time", async () => {
    let lookups = 0;
    __setOutboundGuardForTests({
      isBlocked,
      // Subscribe time answered public; the send-time lookup answers the metadata address.
      resolve: async () => {
        lookups += 1;
        return lookups === 1
          ? [{ address: "127.0.0.1", family: 4 }]
          : [{ address: "169.254.169.254", family: 4 }];
      },
    });
    // Simulate the subscribe-time lookup having consumed the public answer.
    await (
      await import("../../server/services/url-guard")
    ).validateOutboundUrl("http://rebind.test/x");
    storageMock.getPushSubscriptionsByUserId.mockResolvedValue([makeSub("s1", "rebind.test")]);

    const result = await sendPushNotification("u1", payload);

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(seen).toHaveLength(0);
    expect(storageMock.deactivatePushSubscription).not.toHaveBeenCalled();
  });

  it("delivers to the pinned public address", async () => {
    __setOutboundGuardForTests({
      isBlocked,
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    storageMock.getPushSubscriptionsByUserId.mockResolvedValue([makeSub("s2", "push.test")]);

    const result = await sendPushNotification("u1", payload);

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ host: `push.test:${port}`, path: "/push/s2" });
  });

  it("still deactivates a subscription the push service reports gone (410)", async () => {
    respondWith = 410;
    __setOutboundGuardForTests({
      isBlocked,
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    storageMock.getPushSubscriptionsByUserId.mockResolvedValue([makeSub("s3", "push.test")]);

    const result = await sendPushNotification("u1", payload);

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(storageMock.deactivatePushSubscription).toHaveBeenCalledWith("s3", "u1");
  });
});
