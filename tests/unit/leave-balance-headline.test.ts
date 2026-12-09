// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { LeaveBalanceCards } from "../../client/src/pages/payroll/LeaveTab";

const base = {
  leaveTypeId: "x",
  nameAr: null,
  accruedDays: 0,
  takenDays: 0,
  pendingDays: 0,
  balanceDays: 0,
};

describe("T-986 leave balance cards headline", () => {
  it("non-accruing type shows taken days, no remaining headline; accruing shows carried-in", async () => {
    await loadNamespaces("en", ["common", "firm", "hr", "components"]);
    const prior = useI18n.getState().locale;
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    const node = document.createElement("div");
    document.body.appendChild(node);
    const root = createRoot(node);
    try {
      await act(async () => {
        root.render(
          createElement(LeaveBalanceCards, {
            columnsClassName: "grid",
            balances: [
              {
                ...base,
                leaveTypeId: "u",
                nameEn: "Unpaid leave",
                accrualMethod: "none",
                takenDays: 3,
              },
              {
                ...base,
                leaveTypeId: "a",
                nameEn: "Annual leave",
                accrualMethod: "monthly",
                accruedDays: 2.5,
                carriedInDays: 15,
                balanceDays: 17.5,
              },
            ],
          })
        );
      });
      const cards = Array.from(node.querySelectorAll(".rounded-lg"));
      expect(cards).toHaveLength(2);
      const [unpaid, annual] = cards.map((c) => c.textContent ?? "");
      expect(unpaid).toContain("3 days taken");
      expect(unpaid).not.toContain("remaining");
      expect(unpaid).not.toContain("carried in");
      expect(annual).toContain("17.5 days remaining");
      expect(annual).toContain("carried in 15");
    } finally {
      await act(async () => root.unmount());
      node.remove();
      useI18n.setState({ locale: prior });
      env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
    }
  });
});
