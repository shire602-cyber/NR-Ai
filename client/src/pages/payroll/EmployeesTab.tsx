import { uaeToday } from "@shared/uae-date";
import { COUNTRIES, resolveCountryCode } from "@shared/countries";
import { errorHeading } from "@/lib/error-heading";
import { formatDate } from "@/lib/format-date";
import { translateNow } from "@/lib/i18n";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { TrialReadOnlyContext } from "@/lib/trial-access";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { EmptyState } from "@/components/ui/empty-state";
import { DatePicker } from "@/components/ui/date-picker";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Archive, Edit, Plus, Trash2, UserX } from "lucide-react";
import { RowActions } from "@/components/ui/row-actions";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Money } from "@/components/ui/money";
import { Disclosure } from "@/components/ui/disclosure";
import {
  ErrorSummary,
  Field,
  FormActions,
  FormGrid,
  FormSection,
} from "@/components/ui/form-layout";
import { useFormGate } from "@/hooks/use-form-gate";
import { dayOnly, errorMessage, useHr, type Employee } from "./shared";
import { apiFieldErrors, type FieldMessages } from "@/lib/api-field-errors";
import { StatusBadge } from "./StatusBadge";

type FormState = Record<string, string>;

const TEXT_FIELDS: Array<{ key: string; label: string; type?: string; col?: keyof Employee }> = [
  { key: "fullName", label: "hr.field.fullName", col: "full_name" },
  { key: "fullNameAr", label: "hr.field.fullNameAr", col: "full_name_ar" },
  { key: "employeeNumber", label: "hr.field.employeeNumber", col: "employee_number" },
  { key: "nationality", label: "hr.field.nationality", col: "nationality" },
  { key: "email", label: "hr.field.email", type: "email", col: "email" },
  { key: "emiratesId", label: "hr.field.emiratesId", col: "emirates_id" },
  {
    key: "emiratesIdExpiry",
    label: "hr.field.emiratesIdExpiry",
    type: "date",
    col: "emirates_id_expiry",
  },
  { key: "passportNumber", label: "hr.field.passportNumber", col: "passport_number" },
  { key: "passportExpiry", label: "hr.field.passportExpiry", type: "date", col: "passport_expiry" },
  { key: "visaNumber", label: "hr.field.visaNumber", col: "visa_number" },
  { key: "visaExpiry", label: "hr.field.visaExpiry", type: "date", col: "visa_expiry" },
  { key: "laborCardNumber", label: "hr.field.laborCardNumber", col: "labor_card_number" },
  {
    key: "laborCardExpiry",
    label: "hr.field.laborCardExpiry",
    type: "date",
    col: "labor_card_expiry",
  },
  { key: "molPersonId", label: "hr.field.molPersonId", col: "mol_person_id" },
  { key: "bankName", label: "hr.field.bankName", col: "bank_name" },
  { key: "iban", label: "hr.field.iban", col: "iban" },
  { key: "routingCode", label: "hr.field.routingCode", col: "routing_code" },
  { key: "department", label: "hr.field.department", col: "department" },
  { key: "designation", label: "hr.field.designation", col: "designation" },
  { key: "joinDate", label: "hr.field.joinDate", type: "date", col: "join_date" },
  { key: "contractStart", label: "hr.field.contractStart", type: "date", col: "contract_start" },
  { key: "contractEnd", label: "hr.field.contractEnd", type: "date", col: "contract_end" },
  { key: "salaryCurrency", label: "hr.field.salaryCurrency", col: "salary_currency" },
  { key: "basicSalary", label: "hr.field.basicSalary", type: "number", col: "basic_salary" },
  {
    key: "housingAllowance",
    label: "hr.field.housingAllowance",
    type: "number",
    col: "housing_allowance",
  },
  {
    key: "transportAllowance",
    label: "hr.field.transportAllowance",
    type: "number",
    col: "transport_allowance",
  },
  {
    key: "otherAllowance",
    label: "hr.field.otherAllowance",
    type: "number",
    col: "other_allowance",
  },
  {
    key: "openingGratuityProvision",
    label: "hr.field.openingGratuityProvisionAtGoLive",
    type: "number",
    col: "opening_gratuity_provision",
  },
  {
    key: "openingGratuityAsOf",
    label: "hr.field.openingGratuityAsOf",
    type: "date",
    col: "opening_gratuity_as_of",
  },
];

const FIELD_BY_KEY = new Map(TEXT_FIELDS.map((f) => [f.key, f]));
/** Always-open sections of the employee form. */
const OPEN_EMPLOYEE_SECTIONS: Array<{ title: string; keys: string[] }> = [
  {
    title: "forms.section.personal",
    keys: ["fullName", "fullNameAr", "employeeNumber", "nationality", "email", "joinDate"],
  },
  {
    title: "forms.section.pay",
    keys: [
      "salaryCurrency",
      "basicSalary",
      "housingAllowance",
      "transportAllowance",
      "otherAllowance",
      "pensionScheme",
    ],
  },
  { title: "forms.section.wps", keys: ["bankName", "iban", "routingCode"] },
];
/** Optional identity and employment sections collapsed under "More details". */
const MORE_DETAILS_SECTIONS: Array<{ title: string; keys: string[] }> = [
  {
    title: "forms.employee.documents",
    keys: [
      "emiratesId",
      "emiratesIdExpiry",
      "passportNumber",
      "passportExpiry",
      "visaNumber",
      "visaExpiry",
      "laborCardNumber",
      "laborCardExpiry",
      "molPersonId",
    ],
  },
  {
    title: "forms.section.employment",
    keys: ["department", "designation", "contractType", "contractStart", "contractEnd"],
  },
];
const MORE_DETAILS_KEYS = MORE_DETAILS_SECTIONS.flatMap((s) => s.keys);
const OPENING_BALANCE_KEYS = ["openingGratuityProvision", "openingGratuityAsOf"] as const;
/** Select sentinel to clear nationality (Radix items cannot carry ""). */
const NATIONALITY_NONE = "__none__";
/** UAE and GCC ISO alpha-2 codes eligible for statutory pension schemes. */
const PRIORITY_COUNTRY_CODES = ["AE", "SA", "BH", "KW", "OM", "QA"] as const;
const PENSION_COUNTRY_CODES = new Set<string>(PRIORITY_COUNTRY_CODES);
const COUNTRY_BY_CODE = new Map(COUNTRIES.map((row) => [row[0], row]));
const PRIORITY_COUNTRIES = PRIORITY_COUNTRY_CODES.map((code) => COUNTRY_BY_CODE.get(code)!).filter(
  Boolean
);
const OTHER_COUNTRIES = COUNTRIES.filter((row) => !PENSION_COUNTRY_CODES.has(row[0]));
/** Latin identifiers and codes: LTR, tabular, start-aligned in Arabic. */
const LTR_KEYS = new Set([
  "employeeNumber",
  "email",
  "emiratesId",
  "passportNumber",
  "visaNumber",
  "laborCardNumber",
  "molPersonId",
  "iban",
  "routingCode",
  "salaryCurrency",
]);

const CONTRACT_TYPES = ["full_time", "part_time", "temporary", "flexible", "remote", "job_sharing"];
/** A4 (M11): "auto" = by nationality (GPSSA); "adpf" = Abu Dhabi Pension Fund member. */
const PENSION_SCHEME_OPTIONS = ["auto", "gpssa", "adpf"] as const;
const DATE_KEYS = new Set(TEXT_FIELDS.filter((f) => f.type === "date").map((f) => f.key));

function toForm(emp: Employee | null): FormState {
  const out: FormState = {
    contractType: emp?.contract_type ?? "",
    pensionScheme: (emp?.pension_scheme as string | null | undefined) ?? "",
  };
  for (const f of TEXT_FIELDS) {
    const v = emp && f.col ? emp[f.col] : null;
    out[f.key] =
      v === null || v === undefined ? "" : DATE_KEYS.has(f.key) ? dayOnly(String(v)) : String(v);
  }
  if (!emp) out.salaryCurrency = "AED";
  return out;
}

interface ExpiryRow {
  employeeName: string;
  document: string;
  expiryDate: string;
  daysLeft: number;
}

/**
 * Expiring-documents banner (T-879): replaces the Payroll > WPS "Document expiries" card.
 * Same endpoint, same permissions (the server gates it); renders nothing while loading, on a
 * failed load, or when no document is expiring.
 */
export function ExpiringDocumentsBanner({ companyId }: { companyId: string }) {
  const { tx, locale } = useHr();
  const [expanded, setExpanded] = useState(false);
  const {
    data: expiries = [],
    isLoadingError,
    error,
    refetch,
  } = useQuery<ExpiryRow[]>({
    queryKey: [`/api/companies/${companyId}/payroll/expiries`],
  });
  if (isLoadingError) {
    return (
      <LoadErrorState
        compact
        error={error}
        onRetry={() => void refetch()}
        testId="expiring-documents-error"
      />
    );
  }
  if (expiries.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="expiring-documents-banner"
      className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      <button
        type="button"
        className="font-medium underline-offset-2 hover:underline"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        data-testid="button-expiring-documents"
      >
        {tx("hr.expiringDocuments", { count: expiries.length })}
      </button>
      <span className="ms-2 text-xs opacity-80">{tx("hr.expiriesHint")}</span>
      {expanded && (
        <ul className="mt-2 space-y-1">
          {expiries.map((x, i) => (
            <li key={i}>
              {x.employeeName} · {tx(`hr.doc.${x.document}`)} · {formatDate(x.expiryDate, locale)} ·{" "}
              {tx("hr.daysLeft", { days: x.daysLeft })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const EMPTY_SERVER_ERRORS: FieldMessages = {};
/** A paused or hung refetch must not keep Add/Edit locked for good. */
const REFETCH_LOCK_MAX_MS = 10_000;
const LOCKED_BUTTON_CLASS = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/** Resolves when the promise settles (either way) or after `ms`, whichever comes first. */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

interface SaveVariables {
  form: FormState;
  session: number;
  companyId: string;
  editing: Employee | null;
}

interface EmployeeFormDialogProps {
  open: boolean;
  editing: Employee | null;
  serverErrors: FieldMessages;
  clearServerError: (field: string) => void;
  onOpenChange: (open: boolean) => void;
  // i18n-ignore: TypeScript type, not UI text
  onSubmit: (form: FormState) => Promise<unknown>;
  isSaving: boolean;
}

function EmployeeFormDialog({
  open,
  editing,
  serverErrors,
  clearServerError: onClearServerError,
  onOpenChange,
  onSubmit,
  isSaving,
}: EmployeeFormDialogProps) {
  const readOnly = useContext(TrialReadOnlyContext);
  // The server requires payroll.manage for every employee write (approvers cannot).
  const { gate, can } = useCompanyPermission();
  const { tx, locale } = useHr();
  const [form, setForm] = useState<FormState>(() => toForm(editing));
  const submittingRef = useRef(false);
  const formGate = useFormGate([
    { id: "emp-fullName", label: tx("hr.field.fullName"), invalid: !form.fullName },
  ]);

  const sortedOtherCountries = useMemo(
    () =>
      [...OTHER_COUNTRIES].sort((a, b) =>
        (locale === "ar" ? a[3] : a[2]).localeCompare(
          locale === "ar" ? b[3] : b[2],
          locale === "ar" ? "ar" : "en"
        )
      ),
    [locale]
  );

  const rawNationality = form.nationality.trim().toUpperCase();
  const resolvedNationality = resolveCountryCode(form.nationality);
  const nationalitySelectValue = resolvedNationality ?? rawNationality;
  const hasUnknownNationality =
    Boolean(nationalitySelectValue) && !COUNTRY_BY_CODE.has(nationalitySelectValue);
  const showPensionScheme =
    !rawNationality ||
    (resolvedNationality !== null && PENSION_COUNTRY_CODES.has(resolvedNationality)) ||
    Boolean(form.pensionScheme) ||
    Boolean(editing?.pension_scheme) ||
    Boolean(serverErrors.pensionScheme);
  const moreDetailsForceOpen = MORE_DETAILS_KEYS.some(
    (k) =>
      Boolean(form[k]?.trim()) || Boolean(serverErrors[k]) || Boolean(formGate.errorFor(`emp-${k}`))
  );
  const openingBalancesForceOpen = OPENING_BALANCE_KEYS.some(
    (k) =>
      Boolean(form[k]?.trim()) || Boolean(serverErrors[k]) || Boolean(formGate.errorFor(`emp-${k}`))
  );

  const clearServerError = (field: string) => {
    if (serverErrors[field]) {
      onClearServerError(field);
    }
  };

  const handleOpenChange = (o: boolean) => {
    if (!o) {
      formGate.reset();
    }
    onOpenChange(o);
  };

  const renderField = (k: string) => {
    if (k === "nationality") {
      return (
        <Field
          key={k}
          id="emp-nationality"
          label={tx("hr.field.nationality")}
          error={serverErrors.nationality}
        >
          <Select
            value={nationalitySelectValue}
            onValueChange={(v) => {
              setForm({ ...form, nationality: v === NATIONALITY_NONE ? "" : v });
              clearServerError("nationality");
            }}
          >
            <SelectTrigger
              id="emp-nationality"
              aria-invalid={serverErrors.nationality ? true : undefined}
              aria-describedby={serverErrors.nationality ? "emp-nationality-error" : undefined}
            >
              <SelectValue placeholder={tx("hr.select")} />
            </SelectTrigger>
            <SelectContent className="max-h-72">
              {nationalitySelectValue && (
                <>
                  <SelectItem value={NATIONALITY_NONE}>{tx("hr.nationalityNone")}</SelectItem>
                  <SelectSeparator />
                </>
              )}
              {hasUnknownNationality && (
                <>
                  <SelectItem value={nationalitySelectValue}>{nationalitySelectValue}</SelectItem>
                  <SelectSeparator />
                </>
              )}
              {PRIORITY_COUNTRIES.map(([code, , en, ar]) => (
                <SelectItem key={code} value={code}>
                  {locale === "ar" ? ar : en}
                </SelectItem>
              ))}
              <SelectSeparator />
              {sortedOtherCountries.map(([code, , en, ar]) => (
                <SelectItem key={code} value={code}>
                  {locale === "ar" ? ar : en}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      );
    }
    if (k === "pensionScheme") {
      if (!showPensionScheme) return null;
      return (
        <Field
          key={k}
          id="emp-pensionScheme"
          label={tx("hr.field.pensionScheme")}
          help={tx("hr.pensionSchemeHint")}
          error={serverErrors.pensionScheme}
        >
          <Select
            value={form.pensionScheme || "auto"}
            onValueChange={(v) => {
              setForm({ ...form, pensionScheme: v === "auto" ? "" : v });
              clearServerError("pensionScheme");
            }}
          >
            <SelectTrigger
              id="emp-pensionScheme"
              aria-invalid={serverErrors.pensionScheme ? true : undefined}
              aria-describedby={
                serverErrors.pensionScheme
                  ? "emp-pensionScheme-help emp-pensionScheme-error"
                  : "emp-pensionScheme-help"
              }
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PENSION_SCHEME_OPTIONS.map((c) => (
                <SelectItem key={c} value={c}>
                  {tx(`hr.pensionScheme.${c}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      );
    }
    if (k === "contractType") {
      return (
        <Field
          key={k}
          id="emp-contractType"
          label={tx("hr.field.contractType")}
          error={serverErrors.contractType}
        >
          <Select
            value={form.contractType || undefined}
            onValueChange={(v) => {
              setForm({ ...form, contractType: v });
              clearServerError("contractType");
            }}
          >
            <SelectTrigger
              id="emp-contractType"
              aria-invalid={serverErrors.contractType ? true : undefined}
              aria-describedby={serverErrors.contractType ? "emp-contractType-error" : undefined}
            >
              <SelectValue placeholder={tx("hr.select")} />
            </SelectTrigger>
            <SelectContent>
              {CONTRACT_TYPES.map((c) => (
                <SelectItem key={c} value={c}>
                  {tx(`hr.contract.${c}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      );
    }
    const f = FIELD_BY_KEY.get(k)!;
    return (
      <Field
        key={f.key}
        id={`emp-${f.key}`}
        label={tx(f.label)}
        required={f.key === "fullName"}
        error={formGate.errorFor(`emp-${f.key}`) ?? serverErrors[f.key]}
      >
        <Input
          type={f.type === "number" ? "text" : (f.type ?? "text")}
          inputMode={f.type === "number" ? "decimal" : undefined}
          ltr={LTR_KEYS.has(f.key)}
          dir={
            f.key === "fullNameAr"
              ? "rtl"
              : f.type === "date"
                ? "ltr"
                : LTR_KEYS.has(f.key)
                  ? undefined
                  : "auto"
          }
          value={form[f.key] ?? ""}
          onChange={(ev) => {
            setForm({ ...form, [f.key]: ev.target.value });
            clearServerError(f.key);
          }}
        />
      </Field>
    );
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg" data-testid="dialog-employee-form">
        <DialogHeader>
          <DialogTitle>{tx(editing ? "hr.editEmployee" : "hr.addEmployee")}</DialogTitle>
          <DialogDescription>{tx("hr.employeeFormHint")}</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              submittingRef.current ||
              isSaving ||
              !can("payroll.manage") ||
              !formGate.attempt()
            ) {
              return;
            }
            submittingRef.current = true;
            const clearSubmitting = () => {
              submittingRef.current = false;
            };
            void onSubmit(form).then(clearSubmitting, clearSubmitting);
          }}
        >
          <ErrorSummary items={formGate.summary} />
          {OPEN_EMPLOYEE_SECTIONS.map((section) => (
            <FormSection key={section.title} title={tx(section.title)}>
              <FormGrid>{section.keys.map(renderField)}</FormGrid>
            </FormSection>
          ))}
          <Disclosure
            key={`more-${editing?.id ?? "new"}`}
            title={tx("forms.employee.moreDetails")}
            forceOpen={moreDetailsForceOpen}
            data-testid="employee-more-details"
            contentClassName="space-y-6 pt-4"
          >
            {MORE_DETAILS_SECTIONS.map((section) => (
              <FormSection key={section.title} title={tx(section.title)}>
                <FormGrid>{section.keys.map(renderField)}</FormGrid>
              </FormSection>
            ))}
          </Disclosure>
          {editing && (
            <Disclosure
              key={`opening-${editing.id}`}
              title={tx("forms.employee.openingBalances")}
              forceOpen={openingBalancesForceOpen}
              data-testid="employee-opening-balances"
              contentClassName="pt-4"
            >
              <FormGrid>{OPENING_BALANCE_KEYS.map(renderField)}</FormGrid>
            </Disclosure>
          )}
          <FormActions sticky>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              {tx("hr.cancel")}
            </Button>
            <Button
              type="submit"
              className="sm:min-w-32"
              disabled={readOnly || isSaving}
              {...gate("payroll.manage")}
            >
              {tx("hr.save")}
            </Button>
          </FormActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function EmployeesTab({ companyId }: { companyId: string }) {
  const readOnly = useContext(TrialReadOnlyContext);
  // The server requires payroll.manage for every employee write (approvers cannot).
  const { gate } = useCompanyPermission();
  const { tx } = useHr();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const key = [`/api/companies/${companyId}/employees`];
  const {
    data: employees = [],
    isPending,
    isLoadingError,
    isRefetchError,
    error: loadError,
    refetch,
  } = useQuery<Employee[]>({ queryKey: key });
  const [seenCompanyId, setSeenCompanyId] = useState(companyId);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [dialogOpenFor, setDialogOpenFor] = useState<string | null>(null);
  const [dialogSession, setDialogSession] = useState(0);
  // Saves per company that are still in flight or waiting for the list to refetch. While one is
  // pending, Add and Edit stay shut so no dialog can open on stale values and undo it.
  const [pendingSaves, setPendingSaves] = useState<Record<string, number>>({});
  const saveLocked = (pendingSaves[companyId] ?? 0) > 0;
  const [terminating, setTerminating] = useState<Employee | null>(null);
  // Archive / delete confirmation: one state, one close handler for every close path.
  const [confirming, setConfirming] = useState<{
    kind: "archive" | "delete";
    employee: Employee;
  } | null>(null);
  // X4 (J3): field messages from the server (bad IBAN, duplicate Emirates ID, ...).
  const [serverErrors, setServerErrors] = useState<FieldMessages>({});
  const [termDate, setTermDate] = useState("");
  const [termReason, setTermReason] = useState("");
  const [search, setSearch] = useState("");

  if (seenCompanyId !== companyId) {
    setSeenCompanyId(companyId);
    setDialogOpenFor(null);
    setEditing(null);
    setServerErrors({});
  }

  const open = dialogOpenFor === companyId;
  const liveDialogRef = useRef({ session: dialogSession, companyId, open });
  useLayoutEffect(() => {
    liveDialogRef.current = { session: dialogSession, companyId, open };
  }, [dialogSession, companyId, open]);

  const clearServerError = useCallback((field: string) => {
    setServerErrors((prev) => {
      if (!prev[field]) return prev;
      const { [field]: _cleared, ...rest } = prev;
      return rest;
    });
  }, []);

  const handleDialogOpenChange = (o: boolean) => {
    setDialogOpenFor(o ? companyId : null);
    if (!o) {
      setServerErrors({});
    }
  };

  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const fail = (err: unknown) =>
    toast({ title: errorHeading(err), description: errorMessage(err), variant: "destructive" });

  const save = useMutation({
    mutationFn: async ({
      form,
      companyId: targetCompanyId,
      editing: targetEditing,
    }: SaveVariables) => {
      const body: Record<string, string> = {};
      for (const [k, v] of Object.entries(form)) {
        // Create: omit blanks. Update: "" clears the field.
        if (v !== "" || targetEditing) body[k] = v;
      }
      return targetEditing
        ? apiRequest("PATCH", `/api/employees/${targetEditing.id}`, body)
        : apiRequest("POST", `/api/companies/${targetCompanyId}/employees`, body);
    },
    onSuccess: (_data, variables) => {
      const refetched = queryClient.invalidateQueries({
        queryKey: [`/api/companies/${variables.companyId}/employees`],
      });
      const live = liveDialogRef.current;
      if (
        live.open &&
        live.session === variables.session &&
        live.companyId === variables.companyId
      ) {
        setDialogOpenFor(null);
        setServerErrors({});
      }
      toast({ title: tx(variables.editing ? "hr.employeeUpdated" : "hr.employeeCreated") });
      // The save counts as pending until the list shows the new data (bounded).
      return settleWithin(refetched, REFETCH_LOCK_MAX_MS);
    },
    onError: (err: unknown, variables) => {
      const fields = apiFieldErrors(err, (code, field) =>
        code === "EMPLOYEE_DUPLICATE" ? tx(`hr.duplicate.${field}`) : undefined
      );
      const live = liveDialogRef.current;
      if (
        live.open &&
        live.session === variables.session &&
        live.companyId === variables.companyId
      ) {
        setServerErrors(fields);
      }
      const names = Object.keys(fields)
        .map((k) => (FIELD_BY_KEY.get(k) ? tx(FIELD_BY_KEY.get(k)!.label) : k))
        .join(", ");
      const who = variables.editing?.full_name || variables.form.fullName;
      const detail = names ? tx("hr.fixFields", { fields: names }) : errorMessage(err);
      toast({
        title: names ? translateNow("common.errorHeading.fields") : errorHeading(err),
        description: who ? `${who}: ${detail}` : detail,
        variant: "destructive",
      });
    },
  });

  const runSave = async (form: FormState) => {
    const target = companyId;
    setPendingSaves((p) => ({ ...p, [target]: (p[target] ?? 0) + 1 }));
    try {
      return await save.mutateAsync({ form, session: dialogSession, companyId: target, editing });
    } finally {
      setPendingSaves((p) => ({ ...p, [target]: Math.max(0, (p[target] ?? 1) - 1) }));
    }
  };

  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/employees/${id}`),
    onSuccess: () => {
      refresh();
      toast({ title: tx("hr.employeeDeleted") });
    },
    onError: fail,
  });

  const archive = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/employees/${id}/archive`, {}),
    onSuccess: () => {
      refresh();
      toast({ title: tx("hr.employeeArchived") });
    },
    onError: fail,
  });

  const terminate = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/employees/${terminating!.id}/terminate`, {
        terminationDate: termDate,
        reason: termReason,
      }),
    onSuccess: () => {
      refresh();
      setTerminating(null);
      toast({ title: tx("hr.employeeTerminated") });
    },
    onError: fail,
  });

  /**
   * Edit button plus a More menu (End employment, Archive, Delete): shared by the phone list
   * and the table, `prefix` keeps the test ids apart. Archive and Delete ask first.
   */
  const employeeActions = (e: Employee, prefix: string) => (
    <div className="inline-flex items-center justify-end gap-1">
      <Button
        size="sm"
        variant="outline"
        data-testid={`${prefix}-edit-${e.id}`}
        disabled={readOnly || e.status === "terminated"}
        {...gate("payroll.manage")}
        aria-disabled={saveLocked || undefined}
        className={LOCKED_BUTTON_CLASS}
        onClick={() => {
          if (saveLocked) return;
          setEditing(e);
          setServerErrors({});
          setDialogSession((s) => s + 1);
          setDialogOpenFor(companyId);
        }}
      >
        <Edit className="h-4 w-4" aria-hidden />
        {tx("hr.edit")}
      </Button>
      <RowActions
        menuModal={false}
        menuLabel={tx("hr.moreActions")}
        menuTestId={`${prefix}-more-${e.id}`}
        menu={
          <>
            <DropdownMenuItem
              data-testid={`${prefix}-end-${e.id}`}
              disabled={readOnly || e.status === "terminated"}
              {...gate("payroll.manage")}
              onSelect={() => {
                setTerminating(e);
                setTermDate(uaeToday());
                setTermReason("");
              }}
            >
              <UserX aria-hidden />
              {tx("hr.endEmployment")}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid={`${prefix}-archive-${e.id}`}
              disabled={readOnly}
              {...gate("payroll.manage")}
              onSelect={() => setConfirming({ kind: "archive", employee: e })}
            >
              <Archive aria-hidden />
              {tx("hr.archive")}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid={`${prefix}-delete-${e.id}`}
              className="text-destructive focus:text-destructive"
              disabled={readOnly}
              {...gate("payroll.manage")}
              onSelect={() => setConfirming({ kind: "delete", employee: e })}
            >
              <Trash2 aria-hidden />
              {tx("hr.delete")}
            </DropdownMenuItem>
          </>
        }
      />
    </div>
  );

  const filtered = employees.filter((e) => {
    const q = search.trim().toLowerCase();
    return (
      !q ||
      e.full_name.toLowerCase().includes(q) ||
      (e.employee_number ?? "").toLowerCase().includes(q) ||
      (e.department ?? "").toLowerCase().includes(q)
    );
  });

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div>
          <CardTitle>{tx("hr.tab.employees")}</CardTitle>
          <CardDescription>{tx("hr.employeesHint")}</CardDescription>
        </div>
        <Button
          aria-disabled={saveLocked || undefined}
          className={LOCKED_BUTTON_CLASS}
          onClick={() => {
            if (saveLocked) return;
            setEditing(null);
            setServerErrors({});
            setDialogSession((s) => s + 1);
            setDialogOpenFor(companyId);
          }}
          disabled={readOnly}
          {...gate("payroll.manage")}
          data-testid="button-add-employee"
        >
          <Plus className="me-2 h-4 w-4" />
          {tx("hr.addEmployee")}
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <ExpiringDocumentsBanner companyId={companyId} />
        <Input
          placeholder={tx("hr.searchEmployees")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-sm"
        />
        {isRefetchError && (
          <p role="alert" className="mb-3 text-sm text-muted-foreground">
            {tx("hr.refreshFailed")}
          </p>
        )}
        {isPending ? (
          <p role="status" className="text-muted-foreground">
            {tx("hr.loading")}
          </p>
        ) : isLoadingError ? (
          <LoadErrorState
            error={loadError}
            onRetry={() => void refetch()}
            testId="payroll-load-error"
          />
        ) : filtered.length === 0 ? (
          <EmptyState size="sm" title={tx("hr.noEmployees")} />
        ) : (
          <>
            {/* Fable P-d: below 768px each employee is one compact two-line row (about 80 px):
                name and salary, then department, nationality, status and the row actions. */}
            <ul className="divide-hairline md:hidden" data-testid="mobile-employee-list">
              {filtered.map((e) => (
                <li key={e.id} className="space-y-1 py-2.5 first:pt-0 last:pb-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-medium text-foreground">
                      {e.full_name}
                    </p>
                    <Money
                      amount={Number(e.total_salary)}
                      currency={e.salary_currency ?? "AED"}
                      className="shrink-0 text-sm font-semibold text-foreground"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
                      <span className="min-w-0 truncate">
                        {[e.department, e.nationality].filter(Boolean).join(" · ") || "—"}
                      </span>
                      <StatusBadge status={e.status} />
                    </div>
                    <div className="shrink-0">{employeeActions(e, "mobile-employee")}</div>
                  </div>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx("hr.field.fullName")}</TableHead>
                    <TableHead>{tx("hr.field.department")}</TableHead>
                    <TableHead>{tx("hr.field.nationality")}</TableHead>
                    <TableHead data-numeric>{tx("hr.totalSalary")}</TableHead>
                    <TableHead>{tx("hr.statusLabel")}</TableHead>
                    <TableHead data-numeric>{tx("hr.actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell>
                        <div className="font-medium">{e.full_name}</div>
                        {e.full_name_ar && (
                          <div className="text-xs text-muted-foreground">{e.full_name_ar}</div>
                        )}
                      </TableCell>
                      <TableCell>{e.department ?? "—"}</TableCell>
                      <TableCell>{e.nationality ?? "—"}</TableCell>
                      <TableCell data-numeric>
                        <Money
                          amount={Number(e.total_salary)}
                          currency={e.salary_currency ?? "AED"}
                        />
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={e.status} />
                      </TableCell>
                      <TableCell className="text-end space-x-1 rtl:space-x-reverse">
                        {employeeActions(e, "employee")}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
        <p className="text-xs text-muted-foreground">{tx("hr.deleteGuardHint")}</p>
      </CardContent>

      <EmployeeFormDialog
        key={`${companyId}-${dialogSession}`}
        open={open}
        editing={editing}
        serverErrors={open ? serverErrors : EMPTY_SERVER_ERRORS}
        clearServerError={clearServerError}
        onOpenChange={handleDialogOpenChange}
        onSubmit={runSave}
        isSaving={
          save.isPending &&
          save.variables?.session === dialogSession &&
          save.variables?.companyId === companyId
        }
      />

      <AlertDialog open={!!confirming} onOpenChange={(o) => !o && setConfirming(null)}>
        <AlertDialogContent data-testid="dialog-employee-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx(
                confirming?.kind === "delete" ? "hr.deleteConfirmTitle" : "hr.archiveConfirmTitle"
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tx(
                confirming?.kind === "delete" ? "hr.deleteConfirmBody" : "hr.archiveConfirmBody",
                { name: confirming?.employee.full_name ?? "" }
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tx("hr.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-employee-confirm"
              disabled={readOnly || archive.isPending || remove.isPending}
              {...gate("payroll.manage")}
              onClick={() => {
                const c = confirming;
                setConfirming(null);
                if (!c) return;
                if (c.kind === "delete") remove.mutate(c.employee.id);
                else archive.mutate(c.employee.id);
              }}
            >
              {tx(confirming?.kind === "delete" ? "hr.delete" : "hr.archive")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={!!terminating} onOpenChange={(o) => !o && setTerminating(null)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{tx("hr.terminate")}</DialogTitle>
            <DialogDescription>{tx("hr.terminateHint")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div
              role="alert"
              data-testid="terminate-settlement-warning"
              className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
            >
              <p className="font-semibold">{tx("hr.terminateSettlementWarningTitle")}</p>
              <p className="text-xs leading-relaxed">{tx("hr.terminateSettlementWarning")}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="button-open-settlement"
                onClick={() => {
                  setTerminating(null);
                  navigate("/payroll?tab=settlement");
                }}
              >
                {tx("hr.terminateOpenSettlement")}
              </Button>
            </div>
            <div className="space-y-1">
              <Label htmlFor="term-date">{tx("hr.terminationDate")}</Label>
              <DatePicker
                id="term-date"
                value={termDate}
                onChange={(value) => setTermDate(value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="term-reason">{tx("hr.reason")}</Label>
              <Input
                id="term-reason"
                value={termReason}
                onChange={(e) => setTermReason(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTerminating(null)}>
              {tx("hr.cancel")}
            </Button>
            <Button
              onClick={() => terminate.mutate()}
              disabled={readOnly || !termDate || !termReason || terminate.isPending}
              {...gate("payroll.manage")}
            >
              {tx("hr.terminate")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
