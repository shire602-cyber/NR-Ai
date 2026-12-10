import type { Express, Request, Response } from "express";
import { storage } from "../storage";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { z } from "zod";
import { withNotificationCopy } from "../../shared/server-copy";
import { registerNotificationEngine } from "../services/notification-engine.service";
import { registerOutboxJob } from "../outbox";

const notificationScopeQuerySchema = z.object({
  companyId: z.string().guid().optional(),
});

export function registerNotificationRoutes(app: Express) {
  // W4-D: domain events → notifications, daily scans, and the email outbox worker.
  registerNotificationEngine();
  registerOutboxJob();

  // =====================================
  // NOTIFICATIONS & SMART REMINDERS
  // =====================================

  // Get user notifications
  app.get(
    "/api/notifications",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const { companyId } = notificationScopeQuerySchema.parse(req.query);
      if (companyId) {
        await assertCompanyReachable(req.user!, companyId);
      }
      const notifications = await storage.getNotificationsByUserId(userId, companyId);
      const unreadCount = await storage.getUnreadNotificationCount(userId, companyId);
      const otherCompaniesUnread = companyId
        ? Math.max(0, (await storage.getUnreadNotificationCount(userId)) - unreadCount)
        : 0;
      res.json({
        notifications: notifications.map(withNotificationCopy),
        unreadCount,
        otherCompaniesUnread,
      });
    })
  );

  // Get active UAE regulatory news for the in-app news tab.
  app.get(
    "/api/regulatory-news",
    authMiddleware,
    asyncHandler(async (_req: Request, res: Response) => {
      const news = await storage.getRegulatoryNews();
      res.json(news);
    })
  );

  // Mark notification as read (only the owner's row can match)
  app.patch(
    "/api/notifications/:id/read",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params;
      const userId = req.user!.id;
      const notification = await storage.markNotificationAsRead(id, userId);
      if (!notification) {
        return res
          .status(404)
          .json({ message: "Notification not found", code: "NOTIFICATION_NOT_FOUND" });
      }
      res.json(withNotificationCopy(notification));
    })
  );

  // Mark all notifications as read
  app.post(
    "/api/notifications/read-all",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const { companyId } = notificationScopeQuerySchema.parse(req.query);
      if (companyId) {
        await assertCompanyReachable(req.user!, companyId);
      }
      await storage.markAllNotificationsAsRead(userId, companyId);
      res.json({ message: "All notifications marked as read" });
    })
  );

  // Dismiss notification (only the owner's row can match)
  app.patch(
    "/api/notifications/:id/dismiss",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params;
      const userId = req.user!.id;
      const notification = await storage.dismissNotification(id, userId);
      if (!notification) {
        return res
          .status(404)
          .json({ message: "Notification not found", code: "NOTIFICATION_NOT_FOUND" });
      }
      res.json(withNotificationCopy(notification));
    })
  );

  // Create notification (for current user only - system notifications should be created server-side)
  app.post(
    "/api/notifications",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;

      // Validate input with comprehensive schema
      const validationSchema = z.object({
        companyId: z.string().guid().optional(),
        type: z.enum(["deadline", "payment_due", "overdue", "regulatory", "referral", "system"]),
        title: z.string().min(1).max(200),
        message: z.string().min(1).max(2000),
        priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
        actionUrl: z.string().url().optional().nullable(),
        relatedEntityType: z.string().max(50).optional().nullable(),
        relatedEntityId: z.string().guid().optional().nullable(),
      });

      const validated = validationSchema.parse(req.body);

      // Verify user has access to the company if specified
      if (validated.companyId) {
        await assertCompanyReachable(req.user!, validated.companyId);
      }

      // Users can only create notifications for themselves
      const notification = await storage.createNotification({
        ...validated,
        userId,
        isRead: false,
        isDismissed: false,
      });
      res.json(withNotificationCopy(notification));
    })
  );
}
