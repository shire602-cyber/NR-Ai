import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { CT_ADJUSTMENT_CATEGORIES, CT_ADJUSTMENT_CATEGORY_KEYS } from "@shared/ct-workpaper";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Money } from "@/components/ui/money";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useTranslation } from "@/lib/i18n";
import { CtSbrElection, type CtSbrState } from "./CtSbrElection";
import type { CtSbrIneligibleReason } from "./sbrReasons";

interface StoredAdjustment {
  id: string;
  category: string;
  amount: number;
  label?: string;
  notes?: string;
  source?: "manual" | "ledger";
  accountId?: string;
}

/** The server's computation, shown as returned; nothing here is calculated in the client. */
export interface CtServerFigures {
  totalAddBacks: number;
  totalDeductions: number;
  taxableIncome: number;
  taxPayable: number;
}

interface ServerComputation {
  totalAddBacks: number;
  totalDeductions: number;
  taxableIncome: number;
  taxPayable: number;
  smallBusinessRelief?: {
    eligible: boolean;
    applied: boolean;
    ineligibleReason?: CtSbrIneligibleReason;
  };
}

interface DraftRow {
  id: string;
  category: string;
  amount: string;
  label: string;
  notes: string;
  accountId?: string;
}

/** The slice of a saved return this panel reads and the server replies it merges back. */
export interface CtEditableReturn {
  id: string;
  status: string;
  smallBusinessRelief?: boolean;
  workpaper?: unknown;
}

interface WorkpaperSlice {
  adjustments?: StoredAdjustment[];
  ledgerAdjustments?: StoredAdjustment[];
  elections?: { smallBusinessReliefElected?: boolean };
  computation?: ServerComputation;
}

const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;
const EDITABLE_STATUSES = new Set(["draft", "computed"]);

let draftCounter = 0;
const newRowId = () => `manual-${Date.now().toString(36)}-${(draftCounter += 1)}`;

const toDraft = (a: StoredAdjustment): DraftRow => ({
  id: a.id,
  category: a.category,
  amount: String(a.amount),
  label: a.label ?? "",
  notes: a.notes ?? "",
  accountId: a.accountId,
});

// The server accepts 0 (zCtAmount), so a stored zero-amount row must not block the return.
const isValidAmount = (amount: string) => AMOUNT_PATTERN.test(amount.trim());

const isValid = (row: DraftRow) =>
  CT_ADJUSTMENT_CATEGORY_KEYS.includes(row.category as never) && isValidAmount(row.amount);

const signature = (rows: DraftRow[]) => JSON.stringify(rows.map(toBody));

/** Body rows exactly as the server's strict schema takes them (empty text fields omitted). */
const toBody = (row: DraftRow) => ({
  id: row.id,
  category: row.category,
  amount: Number(row.amount.trim()),
  source: "manual" as const,
  ...(row.label.trim() ? { label: row.label.trim() } : {}),
  ...(row.notes.trim() ? { notes: row.notes.trim() } : {}),
  ...(row.accountId ? { accountId: row.accountId } : {}),
});

/**
 * Saved-return panel: Small Business Relief election and the manual adjustments editor. Every
 * write goes to the server (PATCH / compute) and the figures shown are the server's reply. Ledger
 * rows are never sent: the server keeps them separately and replaces them only when the
 * workpaper is pulled from the books. Reviewed, filed, paid and void returns are read-only.
 */
export function CtAdjustmentsEditor({
  taxReturn,
  onUpdated,
  onComputation,
}: {
  taxReturn: CtEditableReturn;
  /**
   * When given, the parent shows the server figures in its own summary and this panel does not
   * render a second one.
   */
  onComputation?: (figures: CtServerFigures | undefined) => void;
  /** Called with the saved return the server sent back (without its `computation`). */
  onUpdated: (saved: CtEditableReturn) => void;
}) {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const { gate } = useCompanyPermission();
  const wp = (taxReturn.workpaper ?? {}) as WorkpaperSlice;
  const editable = EDITABLE_STATUSES.has(taxReturn.status);

  const [elected, setElected] = useState(
    wp.elections?.smallBusinessReliefElected ?? taxReturn.smallBusinessRelief === true
  );
  const [rows, setRows] = useState<DraftRow[]>(() => (wp.adjustments ?? []).map(toDraft));
  // The manual rows as the server last returned them, to tell unsaved edits apart.
  const [savedSignature, setSavedSignature] = useState(() =>
    signature((wp.adjustments ?? []).map(toDraft))
  );
  const [computation, setComputation] = useState<ServerComputation | undefined>(wp.computation);
  const ledgerRows = wp.ledgerAdjustments ?? [];

  // `keepRows`: the election PATCH must not overwrite adjustment edits that are not saved yet.
  const absorb = (
    saved: CtEditableReturn & { computation?: ServerComputation },
    keepRows = false
  ) => {
    const { computation: next, ...ret } = saved;
    const savedWp = (ret.workpaper ?? {}) as WorkpaperSlice;
    setComputation(next ?? savedWp.computation);
    setElected(savedWp.elections?.smallBusinessReliefElected ?? ret.smallBusinessRelief === true);
    const savedRows = (savedWp.adjustments ?? []).map(toDraft);
    setSavedSignature(signature(savedRows));
    if (!keepRows) setRows(savedRows);
    onUpdated(ret);
  };

  const fail = (title: string) => (error: Error) =>
    toast({ variant: "destructive", title, description: error?.message });

  const electMutation = useMutation({
    mutationFn: (next: boolean) =>
      apiRequest("PATCH", `/api/corporate-tax/returns/${taxReturn.id}`, {
        smallBusinessReliefElected: next,
      }),
    onSuccess: (saved) => absorb(saved, true),
    onError: fail(t["corporateTax.sbrSaveFailed"]),
  });
  const saveMutation = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/corporate-tax/returns/${taxReturn.id}`, {
        adjustments: rows.map(toBody),
      }),
    onSuccess: (saved) => {
      absorb(saved);
      toast({ title: t["corporateTax.adjSaved"] });
    },
    onError: fail(t["corporateTax.adjSaveFailed"]),
  });
  const recomputeMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/corporate-tax/returns/${taxReturn.id}/compute`, {
        adjustments: rows.map(toBody),
      }),
    onSuccess: (result) => {
      absorb({ ...result.return, computation: result.computation });
      toast({ title: t["corporateTax.adjRecomputed"] });
    },
    onError: fail(t["corporateTax.adjRecomputeFailed"]),
  });

  const pending = electMutation.isPending || saveMutation.isPending || recomputeMutation.isPending;
  const allValid = rows.every(isValid);
  const locked = !editable || pending;
  const write = gate("documents.write");

  const update = (id: string, patch: Partial<DraftRow>) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  const categoryLabel = (key: string) => {
    const def = (CT_ADJUSTMENT_CATEGORIES as Record<string, { label: string; labelAr: string }>)[
      key
    ];
    return def ? (locale === "ar" ? def.labelAr : def.label) : key;
  };

  useEffect(() => {
    onComputation?.(computation);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computation]);

  const relief = computation?.smallBusinessRelief;
  const sbrState: CtSbrState | null = relief
    ? {
        eligible: relief.eligible,
        applied: relief.applied,
        ineligibleReason: relief.ineligibleReason,
      }
    : null;

  return (
    <section className="space-y-3 border-t pt-3" data-testid="ct-adjustments-editor">
      <CtSbrElection
        idPrefix="ct-return"
        elected={elected}
        onChange={(next) => electMutation.mutate(next)}
        disabled={locked}
        gateProps={write}
        state={sbrState}
      />

      <div>
        <h3 className="font-medium">{t["corporateTax.adjTitle"]}</h3>
        <p className="text-xs text-muted-foreground">{t["corporateTax.adjDescription"]}</p>
      </div>

      {!editable ? (
        <p className="text-xs text-muted-foreground" data-testid="ct-adjustments-readonly">
          {t["corporateTax.adjReadOnly"]}
        </p>
      ) : null}

      {ledgerRows.length > 0 ? (
        <div className="space-y-1" data-testid="ct-ledger-adjustments">
          <p className="text-xs font-medium">{t["corporateTax.adjLedgerTitle"]}</p>
          <ul className="space-y-1 text-xs">
            {ledgerRows.map((row) => (
              <li key={row.id} className="flex justify-between gap-2">
                <span>{row.label || categoryLabel(row.category)}</span>
                <Money amount={row.amount} currency="AED" />
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{t["corporateTax.adjLedgerHint"]}</p>
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t["corporateTax.adjEmpty"]}</p>
      ) : null}
      <ul className="space-y-3">
        {rows.map((row) => (
          <li
            key={row.id}
            className="grid grid-cols-1 gap-2 rounded-md border p-2 sm:grid-cols-2"
            data-testid={`ct-adjustment-${row.id}`}
          >
            <div className="space-y-1">
              <Label htmlFor={`${row.id}-category`}>{t["corporateTax.adjCategory"]}</Label>
              <select
                id={`${row.id}-category`}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={row.category}
                disabled={locked}
                {...write}
                onChange={(event) => update(row.id, { category: event.target.value })}
              >
                {CT_ADJUSTMENT_CATEGORY_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {categoryLabel(key)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${row.id}-amount`}>{t["corporateTax.adjAmount"]}</Label>
              <Input
                id={`${row.id}-amount`}
                inputMode="decimal"
                value={row.amount}
                disabled={locked}
                {...write}
                aria-invalid={!isValidAmount(row.amount)}
                onChange={(event) => update(row.id, { amount: event.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${row.id}-label`}>{t["corporateTax.adjLabel"]}</Label>
              <Input
                id={`${row.id}-label`}
                value={row.label}
                maxLength={200}
                disabled={locked}
                {...write}
                onChange={(event) => update(row.id, { label: event.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${row.id}-notes`}>{t["corporateTax.adjNotes"]}</Label>
              <Input
                id={`${row.id}-notes`}
                value={row.notes}
                maxLength={1000}
                disabled={locked}
                {...write}
                onChange={(event) => update(row.id, { notes: event.target.value })}
              />
            </div>
            <div className="sm:col-span-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={locked}
                {...write}
                aria-label={t["corporateTax.adjRemove"]}
                data-testid={`button-ct-adjustment-remove-${row.id}`}
                onClick={() => setRows((current) => current.filter((r) => r.id !== row.id))}
              >
                <Trash2 className="h-4 w-4 me-1" />
                {t["corporateTax.adjRemove"]}
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {!allValid ? (
        <p className="text-xs text-destructive" role="alert">
          {t["corporateTax.adjInvalid"]}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={locked || rows.length >= 200}
          {...write}
          data-testid="button-ct-adjustment-add"
          onClick={() =>
            setRows((current) => [
              ...current,
              { id: newRowId(), category: "other_addback", amount: "", label: "", notes: "" },
            ])
          }
        >
          <Plus className="h-4 w-4 me-1" />
          {t["corporateTax.adjAdd"]}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={locked || !allValid}
          {...write}
          data-testid="button-ct-adjustments-save"
          onClick={() => saveMutation.mutate()}
        >
          {t["corporateTax.adjSave"]}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={locked || !allValid}
          {...write}
          data-testid="button-ct-recompute"
          onClick={() => recomputeMutation.mutate()}
        >
          {t["corporateTax.adjRecompute"]}
        </Button>
      </div>

      {signature(rows) !== savedSignature ? (
        <p className="text-xs text-destructive" data-testid="ct-adjustments-unsaved">
          {t["corporateTax.adjUnsaved"]}
        </p>
      ) : null}

      {computation && !onComputation ? (
        <dl className="grid grid-cols-2 gap-1 text-xs" data-testid="ct-server-computation">
          <dt className="text-muted-foreground">{t["corporateTax.adjResultAddBacks"]}</dt>
          <dd className="text-end">
            <Money amount={computation.totalAddBacks} currency="AED" />
          </dd>
          <dt className="text-muted-foreground">{t["corporateTax.adjResultDeductions"]}</dt>
          <dd className="text-end">
            <Money amount={computation.totalDeductions} currency="AED" />
          </dd>
          <dt className="text-muted-foreground">{t["corporateTax.adjResultTaxableIncome"]}</dt>
          <dd className="text-end">
            <Money amount={computation.taxableIncome} currency="AED" />
          </dd>
          <dt className="text-muted-foreground">{t["corporateTax.adjResultTaxPayable"]}</dt>
          <dd className="text-end">
            <Money amount={computation.taxPayable} currency="AED" />
          </dd>
        </dl>
      ) : null}
    </section>
  );
}
