export const COMMAND_CENTRE_TABS = ["clients", "alerts", "comparison", "plan"] as const;

export type CommandCentreTab = (typeof COMMAND_CENTRE_TABS)[number];

/** Deep link target (?tab=): unknown or missing values fall back to Client health. */
export function resolveCommandCentreTab(raw: string | null): CommandCentreTab {
  return COMMAND_CENTRE_TABS.find((tab) => tab === raw) ?? "clients";
}
