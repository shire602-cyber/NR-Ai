import { supportEmail } from "../../shared/marketing-brand";
import webpush from "web-push";
import { storage } from "../storage";
import { createLogger } from "../config/logger";
import { errorMessage, errorStatusCode } from "../errors";
import { OutboundUrlBlockedError, safeOutboundFetch } from "./url-guard";

const PUSH_TIMEOUT_MS = 10_000;

const log = createLogger("push-notification");

let initialized = false;
let warned = false;

/**
 * Initialize web push with VAPID keys.
 * Call once at server startup.
 */
export function initWebPush(): boolean {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || `mailto:${supportEmail}`;

  if (!publicKey || !privateKey) {
    if (!warned) log.warn("Web push not configured — VAPID keys not set");
    warned = true;
    return false;
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  initialized = true;
  log.info("Web push initialized with VAPID keys");
  return true;
}

export function isWebPushConfigured(): boolean {
  return initialized || (!!process.env.VAPID_PUBLIC_KEY && !!process.env.VAPID_PRIVATE_KEY);
}

export function getVapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY || null;
}

interface PushPayload {
  title: string;
  body: string;
  url?: string;
  icon?: string;
  badge?: string;
  tag?: string;
}

/**
 * Send a push notification to a specific user.
 * Sends to all active push subscriptions for that user.
 */
export async function sendPushNotification(
  userId: string,
  payload: PushPayload
): Promise<{ sent: number; failed: number }> {
  // W4-D (R16-18): initialise lazily from VAPID env; without VAPID push is
  // requires-external and this is a no-op (never an error).
  if (!initialized && !initWebPush()) {
    return { sent: 0, failed: 0 };
  }

  // Check user preferences
  const prefs = await storage.getNotificationPreferences(userId);
  if (prefs && !prefs.pushEnabled) {
    return { sent: 0, failed: 0 };
  }

  const subscriptions = await storage.getPushSubscriptionsByUserId(userId);
  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0 };
  }

  const notificationPayload = JSON.stringify({
    title: payload.title,
    body: payload.body,
    icon: payload.icon || "/icon-192.png",
    badge: payload.badge || "/icon-192.png",
    data: {
      url: payload.url || "/dashboard",
    },
    tag: payload.tag,
  });

  let sent = 0;
  let failed = 0;

  for (const sub of subscriptions) {
    if (!sub.isActive) continue;

    const pushSubscription = {
      endpoint: sub.endpoint,
      keys: {
        p256dh: sub.p256dhKey,
        auth: sub.authKey,
      },
    };

    try {
      // T-357: the endpoint was validated only at subscribe time. Build the encrypted
      // request with web-push but send it ourselves through safeOutboundFetch, which
      // re-resolves DNS, rejects internal addresses and pins the connection to the
      // validated IP (closes DNS rebinding). Redirects are never followed.
      const details = webpush.generateRequestDetails(pushSubscription, notificationPayload);
      const res = await safeOutboundFetch(
        details.endpoint,
        {
          method: details.method,
          headers: details.headers as unknown as Record<string, string>,
          body: details.body ? new Uint8Array(details.body) : undefined,
        },
        { timeoutMs: PUSH_TIMEOUT_MS, maxRedirects: 0 }
      );
      if (res.status < 200 || res.status > 299) {
        throw Object.assign(new Error(`Push endpoint responded with ${res.status}`), {
          statusCode: res.status,
        });
      }
      sent++;
    } catch (error: unknown) {
      failed++;
      if (error instanceof OutboundUrlBlockedError) {
        log.warn(
          { subscriptionId: sub.id, reason: errorMessage(error) },
          "Push endpoint blocked by outbound guard, skipping"
        );
        continue;
      }
      // If subscription is expired/invalid, deactivate it
      if (errorStatusCode(error) === 404 || errorStatusCode(error) === 410) {
        log.info({ subscriptionId: sub.id }, "Push subscription expired, deactivating");
        await storage.deactivatePushSubscription(sub.id, userId);
      } else {
        log.error(
          { error: errorMessage(error), subscriptionId: sub.id },
          "Failed to send push notification"
        );
      }
    }
  }

  return { sent, failed };
}

/**
 * Send push notifications to multiple users.
 */
export async function sendBulkPushNotifications(
  userIds: string[],
  payload: PushPayload
): Promise<{ sent: number; failed: number }> {
  let totalSent = 0;
  let totalFailed = 0;

  for (const userId of userIds) {
    const result = await sendPushNotification(userId, payload);
    totalSent += result.sent;
    totalFailed += result.failed;
  }

  return { sent: totalSent, failed: totalFailed };
}
