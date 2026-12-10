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
  otherCompaniesUnread: number;
  markAsRead: (id: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  isConnected: boolean;
}

export function useNotifications(scopeCompanyId?: string, enabled = true): UseNotificationsReturn {
  const { data: user } = useCurrentUser();
  const [inbox, setInbox] = useState<{
    scope: string | undefined;
    notifications: AppNotification[];
    unreadCount: number;
    otherCompaniesUnread: number;
  }>({
    scope: scopeCompanyId,
    notifications: [],
    unreadCount: 0,
    otherCompaniesUnread: 0,
  });
  const [isConnected, setIsConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const scopeRef = useRef<string | undefined>(scopeCompanyId);
  const enabledRef = useRef<boolean>(enabled);
  const fetchSeqRef = useRef(0);

  const userIdentity = user
    ? JSON.stringify([user.id, user.companyId, user.role, user.userType, user.permissions])
    : null;

  const fetchNotifications = useCallback(
    async (targetScope: string | undefined, isCurrent: () => boolean) => {
      const seq = ++fetchSeqRef.current;
      try {
        const res = await fetch(apiUrl(notificationsPath(targetScope)), {
          headers: getAuthHeaders(),
          credentials: "include",
        });
        if (!res.ok || !isCurrent() || seq !== fetchSeqRef.current) return;
        const data = await res.json();
        if (!isCurrent() || seq !== fetchSeqRef.current) return;
        setInbox({
          scope: targetScope,
          notifications: data.notifications ?? [],
          unreadCount: data.unreadCount ?? 0,
          otherCompaniesUnread: data.otherCompaniesUnread ?? 0,
        });
      } catch {
        // network error — silently ignore
      }
    },
    []
  );

  // Refetch whenever user identity, scope, or readiness changes; keep latest scope in refs for socket handlers.
  useEffect(() => {
    scopeRef.current = scopeCompanyId;
    enabledRef.current = enabled;

    if (userIdentity === null || !enabled) {
      fetchSeqRef.current += 1;
      return;
    }

    let cancelled = false;
    // Initial load / scope-change refresh; state is only set after the response resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchNotifications(scopeCompanyId, () => !cancelled);

    return () => {
      cancelled = true;
    };
  }, [fetchNotifications, userIdentity, scopeCompanyId, enabled]);

  // Socket subscription is keyed on user identity only so switching companies never reconnects it.
  useEffect(() => {
    if (userIdentity === null) return;

    let cancelled = false;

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

      socket.on("notification:new", () => {
        if (cancelled || !enabledRef.current) return;
        void fetchNotifications(scopeRef.current, () => !cancelled && enabledRef.current);
      });
    });

    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
      socketRef.current = null;
      setInbox({ scope: undefined, notifications: [], unreadCount: 0, otherCompaniesUnread: 0 });
      setIsConnected(false);
    };
  }, [fetchNotifications, userIdentity]);

  const markAsRead = useCallback(async (id: string) => {
    try {
      const res = await fetch(apiUrl(`/api/notifications/${id}/read`), {
        method: "PATCH",
        headers: await withCsrfHeader("PATCH", getAuthHeaders()),
        credentials: "include",
      });
      if (!res.ok) return;
      setInbox((prev) => ({
        ...prev,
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
          ...prev,
          notifications: next,
          unreadCount: next.filter((n) => !n.isRead).length,
          otherCompaniesUnread: scopeCompanyId ? prev.otherCompaniesUnread : 0,
        };
      });
    } catch {
      // ignore
    }
  }, [scopeCompanyId]);

  const current = userIdentity !== null && enabled && inbox.scope === scopeCompanyId;

  return {
    notifications: current ? inbox.notifications : [],
    unreadCount: current ? inbox.unreadCount : 0,
    otherCompaniesUnread: current ? inbox.otherCompaniesUnread : 0,
    markAsRead,
    markAllAsRead,
    isConnected: userIdentity !== null ? isConnected : false,
  };
}
