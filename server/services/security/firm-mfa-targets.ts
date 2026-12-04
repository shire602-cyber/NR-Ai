import type { Request } from "express";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db";
import { storage } from "../../storage";
import { externalPracticesEnabled } from "../firm/link-window";
import { zUuid } from "../../../shared/validators/primitives";
import {
  accessibleClientsQuery,
  canAccessFirmClient,
  listAccessibleClientIds,
  requestedFirmIdFromRequest,
  resolveFirmContext,
  type FirmContext,
} from "../firm/scope";

const BODY_COMPANY_ROUTES = new Set([
  "firm/tasks",
  "firm/time-entries",
  "firm/time-entries/start",
  "firm/vat-workpapers",
  "firm/command-center/staff/assign",
  "firm/comms/send-email",
  "firm/comms/send-whatsapp",
  "firm/email-intake/sources",
  "firm/pipeline/leads",
]);

const COMPANY_LIST_ROUTES = new Set([
  "firm/tasks/generate",
  "firm/bulk/invoices",
  "firm/bulk/period-close",
  "firm/command-center/batch/vat-calculate",
  "firm/command-center/batch/chase-payments",
  "firm/command-center/batch/chase-documents",
]);

const ALL_CLIENT_ROUTES = new Set([
  "firm/billing/run-recurring",
  "firm/command-center/alerts/refresh",
  "firm/email-intake/poll",
  "firm/growth-opportunities/refresh",
  "firm/comms/bulk-remind",
]);

// These list handlers read client records across the authorized set when no filter is supplied.
const FILTERED_CLIENT_LISTS = new Set(["firm/tasks", "firm/time-entries"]);
const ALL_CLIENT_LISTS = new Set([
  "firm/wip",
  "firm/service-invoices",
  "firm/health",
  "firm/health/deadlines",
  "firm/overview",
  "firm/bookkeeper-dashboard",
  "firm/analytics/client-health-summary",
  "firm/analytics/revenue",
  "firm/growth-opportunities",
  "firm/client-links",
  "firm/pipeline",
  "firm/pipeline/leads",
  "firm/email-intake/sources",
  "firm/staff-requests",
]);

const ROW_ROUTES: Array<{
  path: RegExp;
  table: SQL;
  scope: (ctx: FirmContext) => SQL;
  directMember?: boolean;
  bodyCompany?: boolean;
  methods?: string[];
}> = [
  {
    path: /^firm\/tasks\/([^/]+)$/,
    table: sql`firm_tasks`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
  },
  {
    path: /^firm\/requests\/([^/]+)\/review$/,
    table: sql`firm_document_requests`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
  },
  {
    path: /^firm\/engagement-letters\/([^/]+)\/(?:send|withdraw)$/,
    table: sql`firm_engagement_letters`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
  },
  {
    path: /^firm\/service-invoices\/([^/]+)\/(?:send|mark-paid|void)$/,
    table: sql`service_invoices`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
  },
  {
    path: /^firm\/time-entries\/([^/]+)\/stop$/,
    table: sql`firm_time_entries`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId} AND user_id = ${ctx.userId}`,
  },
  {
    path: /^firm\/client-links\/([^/]+)$/,
    table: sql`firm_client_links`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
  },
  {
    path: /^firm\/vat-workpapers\/([^/]+)(?:\/|$)/,
    table: sql`vat_workpapers`,
    scope: () => sql``,
  },
  {
    path: /^firm\/growth-opportunities\/([^/]+)$/,
    table: sql`firm_growth_opportunities`,
    scope: () => sql``,
  },
  {
    path: /^firm\/command-center\/alerts\/([^/]+)\/(?:read|resolve)$/,
    table: sql`firm_alerts`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.userId}`,
  },
  {
    path: /^firm\/email-intake\/messages\/([^/]+)\/task$/,
    table: sql`email_intake_messages`,
    scope: () => sql``,
    // The handler authorises with hasCompanyAccess, which also accepts a direct membership.
    directMember: true,
  },
  {
    // The stored company is gated as well as any companyId in the body.
    path: /^firm\/pipeline\/leads\/([^/]+)$/,
    table: sql`firm_leads`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.firmId}`,
    methods: ["PUT", "DELETE"],
    bodyCompany: true,
  },
  {
    path: /^firm\/email-intake\/sources\/([^/]+)$/,
    table: sql`client_email_sources`,
    scope: (ctx: FirmContext) => sql`AND firm_id = ${ctx.userId}`,
  },
];

function parsedId(value: unknown): string | undefined {
  return zUuid.safeParse(value).data;
}

function pathId(segment: string): string | undefined {
  try {
    return parsedId(decodeURIComponent(segment));
  } catch {
    return undefined; // Route-specific validation handles malformed path input.
  }
}

/**
 * Resolve the company the firm route can act on, independently of the company RBAC exemption.
 * Before dispatch, honor the NR-only workspace mount. The client portfolio, client summaries,
 * communications logs, report packs, journal imports, bank status and command-center health
 * enforce enrollment in the handler using the same authorized targets as their reads or writes.
 */
export async function firmMfaTargetCompanies(
  req: Request,
  user: Express.User,
  { preDispatch = false }: { preDispatch?: boolean } = {}
): Promise<string[]> {
  const path = req.path.toLowerCase().split("/").filter(Boolean).join("/");
  const reads = req.method === "GET" || req.method === "HEAD";
  if (preDispatch && reads && /^firm\/clients\/[^/]+\/summary$/.test(path)) return [];
  const named =
    /^(?:firm\/clients|firm\/email-intake\/completeness)\/([^/]+)(?:\/|$)/.exec(path) ??
    // The message list only; messages/:messageId/task is a row route.
    (reads ? /^firm\/email-intake\/messages\/([^/]+)$/.exec(path) : null);
  const rowRoute = ROW_ROUTES.find(
    ({ path: pattern, methods }) => pattern.test(path) && (!methods || methods.includes(req.method))
  );
  const { companyId, companyIds, items } = (req.body ?? {}) as {
    companyId?: unknown;
    companyIds?: unknown;
    items?: unknown;
  };
  const filteredList = reads && FILTERED_CLIENT_LISTS.has(path);
  const fromBody = !reads && BODY_COMPANY_ROUTES.has(path);
  const fromList = !reads && COMPANY_LIST_ROUTES.has(path);
  const allClients = reads ? ALL_CLIENT_LISTS.has(path) : ALL_CLIENT_ROUTES.has(path);
  const bulkOcr = path === "firm/bulk/ocr";
  if (!named && !rowRoute && !filteredList && !fromBody && !fromList && !allClients && !bulkOcr)
    return [];
  // With external practices on, their staff are checked like NR staff, for the practice they
  // selected with X-Firm-Id (same rules as requireFirmAccess). Off, only NR staff reach this.
  const external = externalPracticesEnabled();
  const ctx = await resolveFirmContext(user, db, external ? requestedFirmIdFromRequest(req) : null);
  if (!ctx || (preDispatch && !ctx.isNr && !external)) return [];

  // A record ID wins over any company named in request input.
  if (rowRoute && !fromBody && !fromList && !allClients) {
    const id = pathId(rowRoute.path.exec(path)![1]);
    if (!id) return [];
    const result = await db.execute<{ company_id: string }>(sql`
      SELECT company_id FROM ${rowRoute.table}
      WHERE id = ${id} ${rowRoute.scope(ctx)}
        AND company_id IN (${accessibleClientsQuery(ctx)})
    `);
    const targets = result.rows.map(({ company_id }) => company_id);
    if (rowRoute.bodyCompany) {
      // The company named in the body is a target too (a lead may be re-pointed).
      const bodyId = parsedId(companyId);
      if (bodyId && !targets.includes(bodyId) && (await canAccessFirmClient(ctx, bodyId)))
        targets.push(bodyId);
    }
    if (targets.length === 0 && rowRoute.directMember) {
      // Same direct company_users fallback as the named routes.
      const stored = await db.execute<{ company_id: string }>(sql`
        SELECT company_id FROM ${rowRoute.table} WHERE id = ${id} ${rowRoute.scope(ctx)}
      `);
      for (const { company_id } of stored.rows) {
        if (await storage.hasCompanyAccess(user.id, company_id, user.firmRole))
          targets.push(company_id);
      }
    }
    return targets;
  }
  if (named || fromBody) {
    const id = named ? pathId(named[1]) : parsedId(companyId);
    if (!id) return [];
    if (await canAccessFirmClient(ctx, id)) return [id];
    // Only the email-intake handlers authorise with hasCompanyAccess, which also accepts a
    // direct company_users membership; the MFA policy of that company must apply there. The
    // firm/clients handlers use canAccessFirmClient only, so a membership (e.g. a grant from
    // another practice) must not draw an MFA 403 when this practice cannot reach the client.
    return named &&
      path.startsWith("firm/email-intake/") &&
      (await storage.hasCompanyAccess(user.id, id, user.firmRole))
      ? [id]
      : [];
  }

  if (filteredList && req.query.companyId !== undefined) {
    const id = parsedId(req.query.companyId);
    return id && (await canAccessFirmClient(ctx, id)) ? [id] : [];
  }
  const accessible = await listAccessibleClientIds(ctx);
  if (filteredList) return accessible;
  if (allClients || (fromList && companyIds === undefined)) return accessible;
  const candidates = bulkOcr
    ? Array.isArray(items)
      ? items.map((item: { companyId?: unknown } | null) => item?.companyId)
      : []
    : Array.isArray(companyIds)
      ? companyIds
      : [];
  const requested = new Set(candidates.map(parsedId));
  return accessible.filter((id) => requested.has(id));
}
