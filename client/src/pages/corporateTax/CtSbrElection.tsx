import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Money } from "@/components/ui/money";
import { T } from "@/components/layout/T";

/** What the server said about Small Business Relief (preview or saved computation). */
export interface CtSbrState {
  eligible: boolean;
  applied: boolean;
  /** Server text explaining eligibility; only the ledger preview carries it. */
  note?: string;
  /** Catalog key for the reason relief is unavailable (saved computation). */
  reasonKey?: string;
  taxPayableWithRelief?: number;
  taxPayableWithoutRelief?: number;
}

/**
 * Small Business Relief election: a switch plus the server's verdict (eligible / not eligible /
 * applied) and the with-vs-without figures when the server returned them. Presentational: the
 * caller owns the election state and what a change does.
 */
export function CtSbrElection({
  idPrefix,
  elected,
  onChange,
  disabled,
  gateProps,
  state,
}: {
  idPrefix: string;
  elected: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  gateProps?: Record<string, unknown>;
  state?: CtSbrState | null;
}) {
  const switchId = `${idPrefix}-sbr-elected`;
  const showFigures =
    state?.eligible &&
    state.taxPayableWithRelief !== undefined &&
    state.taxPayableWithoutRelief !== undefined;
  return (
    <div className="space-y-2 rounded-md border p-3" data-testid={`${idPrefix}-sbr`}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <Label htmlFor={switchId}>
            <T k="corporateTax.sbrElectLabel" />
          </Label>
          <p className="text-xs text-muted-foreground">
            <T k="corporateTax.sbrElectHelp" />
          </p>
        </div>
        <Switch
          id={switchId}
          checked={elected}
          onCheckedChange={onChange}
          disabled={disabled}
          {...gateProps}
          data-testid={`${idPrefix}-sbr-switch`}
        />
      </div>
      {state ? (
        <div className="space-y-1 text-xs" data-testid={`${idPrefix}-sbr-verdict`}>
          {state.applied ? (
            <p>
              <T k="corporateTax.sbrApplied" />
            </p>
          ) : state.eligible ? (
            <p>
              <T k="corporateTax.sbrEligibleNotElected" />
            </p>
          ) : (
            <p>
              <T k="corporateTax.sbrNotEligible" />
            </p>
          )}
          {state.note ? <p className="text-muted-foreground">{state.note}</p> : null}
          {!state.note && state.reasonKey ? (
            <p className="text-muted-foreground">
              <T k={state.reasonKey} />
            </p>
          ) : null}
          {showFigures ? (
            <dl className="grid grid-cols-2 gap-1">
              <dt className="text-muted-foreground">
                <T k="corporateTax.sbrWithRelief" />
              </dt>
              <dd className="text-end">
                <Money amount={state.taxPayableWithRelief ?? 0} currency="AED" />
              </dd>
              <dt className="text-muted-foreground">
                <T k="corporateTax.sbrWithoutRelief" />
              </dt>
              <dd className="text-end">
                <Money amount={state.taxPayableWithoutRelief ?? 0} currency="AED" />
              </dd>
            </dl>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
