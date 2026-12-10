// @vitest-environment jsdom
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSubscription } from "../../client/src/hooks/useSubscription";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "company-1", companies: [], error: null }),
}));

type SubscriptionSnapshot = ReturnType<typeof useSubscription>;
interface SnapshotBox {
  current: SubscriptionSnapshot | null;
}

const subscriptionBody = {
  subscription: {
    id: "sub-1",
    planId: "starter",
    planName: "Starter",
    status: "active",
    billingCycle: "monthly",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    hasStripeCustomer: false,
    hasStripeSubscription: false,
    invoicesCreatedThisMonth: 3,
    receiptsCreatedThisMonth: 1,
    aiCreditsUsedThisMonth: 2,
  },
  limits: {},
  entitlement: {
    state: "active",
    planId: "starter",
    storedPlanId: "starter",
    features: null,
  },
  enforcement: true,
  trialLocked: false,
  checkoutAvailable: true,
};

const usageBody = {
  plan: "starter",
  usage: {
    invoices: { used: 3, limit: 10 },
    receipts: { used: 1, limit: 10 },
    aiCredits: { used: 2, limit: 10 },
    users: { used: 1, limit: -1 },
    storage: { used: null, limit: 1024 },
  },
};

let subscriptionHandler: () => Promise<Response> | Response;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith("/billing/subscription")) return subscriptionHandler();
  if (url.endsWith("/billing/usage")) return Response.json(usageBody);
  return Response.json({ message: "Not found" }, { status: 404 });
});

const countRequests = (suffix: string) =>
  fetchMock.mock.calls.filter((call) => String(call[0]).endsWith(suffix)).length;

beforeEach(() => {
  subscriptionHandler = () => Response.json(subscriptionBody);
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mount(element: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, element));
  });
  const settle = (check: () => void) =>
    vi.waitFor(
      async () => {
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
        check();
      },
      { timeout: 10000 }
    );
  const unmount = () => {
    act(() => root.unmount());
    container.remove();
    client.clear();
  };
  return { settle, unmount };
}

function DefaultSubscriptionProbe({ box }: { box: SnapshotBox }) {
  box.current = useSubscription();
  return React.createElement("div", { "data-testid": "probe" });
}

function UsageSubscriptionProbe({ box }: { box: SnapshotBox }) {
  box.current = useSubscription({ includeUsage: true });
  return React.createElement("div", { "data-testid": "probe" });
}

describe("T-1031 lazy billing usage", () => {
  it("shell caller with default options makes no /billing/usage request", async () => {
    const box: SnapshotBox = { current: null };
    const view = await mount(React.createElement(DefaultSubscriptionProbe, { box }));
    try {
      await view.settle(() => {
        expect(box.current?.planState).toBe("active");
        expect(box.current?.isLoading).toBe(false);
      });
      expect(countRequests("/billing/subscription")).toBe(1);
      expect(countRequests("/billing/usage")).toBe(0);
      expect(box.current?.usage).toBeUndefined();
      expect(box.current?.usageState.loaded).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it("Subscription caller with includeUsage: true requests /billing/usage once", async () => {
    const box: SnapshotBox = { current: null };
    const view = await mount(React.createElement(UsageSubscriptionProbe, { box }));
    try {
      await view.settle(() => {
        expect(box.current?.usageState.loaded).toBe(true);
        expect(box.current?.isLoading).toBe(false);
      });
      expect(countRequests("/billing/subscription")).toBe(1);
      expect(countRequests("/billing/usage")).toBe(1);
      expect(box.current?.usage?.invoices.used).toBe(3);
    } finally {
      view.unmount();
    }
  });

  it("plan-locked route stays locked without loading usage", async () => {
    let resolveSubscription!: (response: Response) => void;
    let subscriptionResolved = false;
    const pendingSubscription = new Promise<Response>((resolve) => {
      resolveSubscription = (response) => {
        subscriptionResolved = true;
        resolve(response);
      };
    });
    subscriptionHandler = () => pendingSubscription;

    const box: SnapshotBox = { current: null };
    const view = await mount(React.createElement(DefaultSubscriptionProbe, { box }));
    try {
      await view.settle(() => {
        expect(countRequests("/billing/subscription")).toBe(1);
        expect(box.current).not.toBeNull();
      });
      expect(box.current?.enforcement).toBe(false);
      expect(box.current?.planState).toBeNull();
      expect(countRequests("/billing/usage")).toBe(0);

      await act(async () => {
        resolveSubscription(
          Response.json({
            ...subscriptionBody,
            enforcement: true,
            entitlement: {
              state: "active",
              planId: "starter",
              storedPlanId: "starter",
              features: { bookkeeping: true, payroll: false },
            },
          })
        );
      });

      await view.settle(() => {
        expect(box.current?.enforcement).toBe(true);
        expect(box.current?.planState).toBe("active");
      });
      expect(box.current?.canWrite("payroll")).toBe(false);
      expect(box.current?.canWrite("bookkeeping")).toBe(true);
      expect(countRequests("/billing/usage")).toBe(0);
    } finally {
      if (!subscriptionResolved) {
        resolveSubscription(Response.json(subscriptionBody));
      }
      view.unmount();
    }
  });
});
