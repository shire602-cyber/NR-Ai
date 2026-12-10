/**
 * T-1088: the EmaraTax appointment steps are a real action with the tax authority. They are shown
 * only for a production connection. A sandbox connection, and a connection whose environment is not
 * known, get no instruction to appoint a provider in EmaraTax.
 */
export type AppointmentMode = "production" | "sandbox" | "unknown";

export function appointmentMode(environment: string | null | undefined): AppointmentMode {
  if (environment === "production") return "production";
  if (environment === "sandbox") return "sandbox";
  return "unknown";
}
