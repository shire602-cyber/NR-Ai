const SHEET_URL_ID = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/;

/** The spreadsheet id a Google Sheets URL points at: the first `/spreadsheets/d/<id>` segment. */
export function sheetIdFromUrl(url: string): string | null {
  return SHEET_URL_ID.exec(url)?.[1] ?? null;
}
