import { useState, useEffect, useCallback, useRef } from "react";
import type { Socket } from "socket.io-client";
import { getAuthHeaders, refreshSession } from "@/lib/auth";
import { API_BASE_URL, apiUrl } from "@/lib/api";
import { withCsrfHeader } from "@/lib/csrf";
import {
  isNotificationInScope,
  notificationsPath,
  notificationsReadAllPath,
} from "@/lib/notification-scope";
import { useCurrentUser } from "./useCurrentUser";

export interface AppNotification {
  id: string;
  userId: string;
  companyId?: string | null;
  companyName?: string | null;
  type: string;
  title: string;
  message: string;
  priority: string;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  actionUrl?: string | null;
  isRead: boolean;
  readAt?: string | null;
  isDismissed: boolean;
  createdAt: string;
}

export interface UseNotificationsReturn {
  notifications: AppNotification[];
  unreadCount: number;
  markAsRead: (id: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  isConnected: boolean;
}

export function useNotifications(scopeCompanyId?: string, enabled = true): UseNotificationsReturn {
  const { data: user } = useCurrentUser();
  const [inbox, setInbox] = useState<{ notifications: AppNotification[]; unreadCount: number }>({
    notifications: [],
    unreadCount: 0,
  });
  const [isConnected, setIsConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);

  const identity =
    user && enabled
      ? JSON.stringify([
          user.id,
          user.companyId,
          user.role,
          user.userType,
          user.permissions,
          scopeCompanyId ?? null,
        ])
      : null;

  const fetchNotifications = useCallback(
    async (isCurrent: () => boolean) => {
      try {
        const res = await fetch(apiUrl(notificationsPath(scopeCompanyId)), {
          headers: getAuthHeaders(),
          credentials: "include",
        });
        if (!res.ok || !isCurrent()) return;
        const data = await res.json();
        if (!isCurrent()) return;
        setInbox({
          notifications: data.notifications ?? [],
          unreadCount: data.unreadCount ?? 0,
        });
      } catch {
        // network error — silently ignore
      }
    },
    [scopeCompanyId]
  );

  useEffect(() => {
    if (identity === null) return;

    let cancelled = false;

    // Initial load for the subscription; state is only set after the response resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchNotifications(() => !cancelled);

    // socket.io-client (15 KB) is fetched after the page is interactive, not with the shell.
    void import("socket.io-client").then(({ io }) => {
      if (cancelled) return;
      const socket = io(API_BASE_URL || window.location.origin, {
        path: "/socket.io",
        withCredentials: true,
        transports: ["websocket", "polling"],
      });

      socketRef.current = socket;

      // socket.io-client never reconnects after a server-side disconnect (token expiry,
      // password change). Retry once; the handshake re-validates the cookie, so a revoked
      // client gets connect_error and stops. The flag resets only after a good connect.
      let retried = false;
      let refreshedForError = false;
      socket.on("connect", () => {
        if (cancelled) return;
        retried = false;
        refreshedForError = false;
        setIsConnected(true);
      });
      socket.on("disconnect", (reason) => {
        if (cancelled) return;
        setIsConnected(false);
        if (reason === "io server disconnect" && !retried) {
          retried = true;
          // No refresh here; an expired token surfaces as connect_error (handled below).
          setTimeout(() => {
            if (!cancelled) socket.connect();
          }, 1000);
        }
      });

      // An expired access token fails the handshake with connect_error. Refresh once per burst
      // (refreshSession is cross-tab safe) and reconnect; the flag resets after a good connect.
      socket.on("connect_error", (err: Error) => {
        if (cancelled) return;
        setIsConnected(false);
        if (refreshedForError) return;
        if (!/invalid token|authentication required/i.test(err?.message ?? "")) return;
        refreshedForError = true;
        setTimeout(() => {
          if (cancelled) return;
          void refreshSession()
            .catch(() => false)
            .then((ok) => {
              if (cancelled) return;
              // A failed refresh does not reconnect; re-arm so a later expiry can refresh again.
              if (ok) socket.connect();
              else refreshedForError = false;
            });
        }, 1000);
      });

      socket.on("notification:new", (notification: AppNotification) => {
        if (cancelled) return;
        if (!isNotificationInScope(notification, scopeCompanyId)) return;
        setInbox((prev) => ({
          notifications: [notification, ...prev.notifications],
          unreadCount: prev.unreadCount + 1,
        }));
      });
    });

    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
      socketRef.current = null;
      setInbox({ notifications: [], unreadCount: 0 });
      setIsConnected(false);
    };
  }, [fetchNotifications, identity, scopeCompanyId]);

  const markAsRead = useCallback(async (id: string) => {
    try {
      const res = await fetch(apiUrl(`/api/notifications/${id}/read`), {
        method: "PATCH",
        headers: await withCsrfHeader("PATCH", getAuthHeaders()),
        credentials: "include",
      });
      if (!res.ok) return;
      setInbox((prev) => ({
        notifications: prev.notifications.map((n) => (n.id === id ? { ...n, isRead: true } : n)),
        unreadCount: Math.max(0, prev.unreadCount - 1),
      }));
    } catch {
      // ignore
    }
  }, []);

  const markAllAsRead = useCallback(async () => {
    try {
      const res = await fetch(apiUrl(notificationsReadAllPath(scopeCompanyId)), {
        method: "POST",
        headers: await withCsrfHeader("POST", getAuthHeaders()),
        credentials: "include",
      });
      if (!res.ok) return;
      setInbox((prev) => {
        const next = prev.notifications.map((n) =>
          isNotificationInScope(n, scopeCompanyId) ? { ...n, isRead: true } : n
        );
        return {
          notifications: next,
          unreadCount: next.filter((n) => !n.isRead).length,
        };
      });
    } catch {
      // ignore
    }
  }, [scopeCompanyId]);

  return {
    notifications: inbox.notifications,
    unreadCount: inbox.unreadCount,
    markAsRead,
    markAllAsRead,
    isConnected,
  };
}
