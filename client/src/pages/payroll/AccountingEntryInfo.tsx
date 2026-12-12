import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { accountDisplayName } from "@/lib/account-name";

interface AccountingEntryInfoProps {
  label: string;
  text: string;
}

/** Tap/click info popover explaining the accounting entry a payroll action posts. */
export function AccountingEntryInfo({ label, text }: AccountingEntryInfoProps) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
        >
          <Info className="h-3.5 w-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-3 text-start text-xs leading-relaxed">
        {text}
      </PopoverContent>
    </Popover>
  );
}

interface AccountOptionLike {
  code?: string | null;
  nameEn?: string | null;
  nameAr?: string | null;
  name?: string | null;
}

/** Payment account option: localized display name followed by its muted GL code. */
export function AccountOptionLabel({
  account,
  locale,
}: {
  account: AccountOptionLike;
  locale: string;
}) {
  const name = accountDisplayName(account, locale);
  return (
    <>
      <span>{name}</span>
      {account.code ? (
        <span className="text-muted-foreground">
          {" · "}
          <span dir="ltr" className="tabular-nums">
            {account.code}
          </span>
        </span>
      ) : null}
    </>
  );
}
