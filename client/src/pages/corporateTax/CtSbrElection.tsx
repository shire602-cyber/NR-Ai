import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Money } from "@/components/ui/money";
import { T } from "@/components/layout/T";
import { SBR_REASON_KEYS, type CtSbrIneligibleReason } from "./sbrReasons";

/** What the server said about Small Business Relief (preview or saved computation). */
export interface CtSbrState {
  eligible: boolean;
  applied: boolean;
  /** Why relief is unavailable; shown with catalog copy so it follows the UI language. */
  ineligibleReason?: CtSbrIneligibleReason | null;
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
          {state.ineligibleReason && SBR_REASON_KEYS[state.ineligibleReason] ? (
            <p className="text-muted-foreground">
              <T k={SBR_REASON_KEYS[state.ineligibleReason]} />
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
