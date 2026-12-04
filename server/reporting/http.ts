/**
 * Small HTTP helpers shared by the report routes: access checks, deprecation
 * headers for legacy aliases (R12-05) and xlsx/csv output with numeric cells
 * (R11-10).
 */
import type { Request, RequestHandler, Response } from "express";
import { storage } from "../storage";
import { DomainError } from "../errors";
import { requireCompanyScope } from "../middleware/companyScope";
import { csvCell } from "../../shared/csv";
import { buildGenericWorkbook, type GenericExportSheet } from "../services/excel-export.service";

export async function assertReportAccess(req: Request, companyId: string): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new DomainError("UNAUTHORIZED", 401);
  const ok = await storage.hasCompanyAccess(userId, companyId);
  if (!ok) throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
}

/** Report-output scope guard (T-113); the implementation is the shared requireCompanyScope. */
export const requireReportCompanyScope: RequestHandler = requireCompanyScope;

/** Mark a legacy alias as deprecated and point at the canonical route. */
export function deprecate(res: Response, successor: string): void {
  res.setHeader("Deprecation", "true");
  res.setHeader("Link", `<${successor}>; rel="successor-version"`);
}

export type ExportFormat = "json" | "xlsx" | "csv";

export function readFormat(value: unknown): ExportFormat {
  if (value === undefined || value === "" || value === "json") return "json";
  if (value === "xlsx" || value === "csv") return value;
  throw new DomainError(
    "INVALID_EXPORT_FORMAT",
    400,
    undefined,
    "format must be json, xlsx or csv"
  );
}

function csvBody(sheet: GenericExportSheet): string {
  const header = sheet.columns.map((c) => csvCell(c.header)).join(",");
  const body = sheet.rows.map((r) => sheet.columns.map((c) => csvCell(r[c.key])).join(","));
  return [header, ...body].join("\r\n") + "\r\n";
}

const CSV_BOM = "﻿";

export function toCsv(sheet: GenericExportSheet): string {
  return CSV_BOM + csvBody(sheet);
}

/**
 * One CSV for one or more sheets. The BOM is written once; with several sheets each
 * block starts with its name as a title line and blocks are separated by a blank line.
 * A single sheet is byte-identical to `toCsv`.
 */
export function tabularCsv(sheets: GenericExportSheet[]): string {
  if (sheets.length === 1) return toCsv(sheets[0]);
  const blocks = sheets.map(
    (s, i) => csvCell(s.sheetName ?? `Sheet ${i + 1}`) + "\r\n" + csvBody(s)
  );
  return CSV_BOM + blocks.join("\r\n");
}

export async function sendTabular(
  res: Response,
  format: "xlsx" | "csv",
  filenameBase: string,
  sheets: GenericExportSheet[]
): Promise<void> {
  const safe = filenameBase.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80) || "report";
  if (format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safe}.csv"`);
    res.send(tabularCsv(sheets));
    return;
  }
  const buf = await buildGenericWorkbook(sheets, { title: filenameBase });
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  res.setHeader("Content-Disposition", `attachment; filename="${safe}.xlsx"`);
  res.send(buf);
}
