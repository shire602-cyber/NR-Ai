import { Link } from "wouter";
import {
  ArrowRight,
  Building2,
  Calculator,
  CheckCircle2,
  Download,
  FileText,
  Landmark,
  Receipt,
  Sparkles,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Money, MoneyCell } from "@/components/ui/money";
import { Progress } from "@/components/ui/progress";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { StatCard } from "@/components/ui/stat-card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { T } from "@/components/layout/T";
import { MarketingLayout } from "@/components/marketing/MarketingLayout";
import { formatDate } from "@/lib/format";
import { formatMessage, useTranslation } from "@/lib/i18n";

// Sample data only (the same fictional company as the landing page previews).
// Names, TRN and bank narratives are sample records, so they are marked
// translate="no"; every label around them comes from the marketing catalog.
const sampleCompany = {
  name: "Pearl Trading LLC",
  trn: "100000000000003",
  period: "Q2 2026",
};

type InvoiceStatus = "paid" | "sent" | "draft";

const STATUS_TONE: Record<InvoiceStatus, StatusTone> = {
  paid: "success",
  sent: "info",
  draft: "neutral",
};

const invoices: {
  number: string;
  customer: string;
  date: string;
  vat: number;
  total: number;
  status: InvoiceStatus;
}[] = [
  {
    number: "INV-1042",
    customer: "Al Noor Retail FZCO",
    date: "2026-06-12",
    vat: 925,
    total: 19425,
    status: "paid",
  },
  {
    number: "INV-1043",
    customer: "Dhow Logistics LLC",
    date: "2026-06-14",
    vat: 460,
    total: 9660,
    status: "sent",
  },
  {
    number: "INV-1044",
    customer: "Palm Office Supplies",
    date: "2026-06-15",
    vat: 315,
    total: 6615,
    status: "draft",
  },
];

const bankLines = [
  {
    date: "2026-06-15",
    description: "AL NOOR RETAIL FZCO",
    amount: 19425,
    match: { kind: "invoice", ref: "INV-1042" },
    confidence: 96,
  },
  {
    date: "2026-06-14",
    description: "ETISALAT UAE",
    amount: -1260,
    match: { kind: "receipt", ref: "RC-338" },
    confidence: 91,
  },
  {
    date: "2026-06-13",
    description: "ADCB BANK CHARGE",
    amount: -42,
    match: { kind: "expense", ref: "" },
    confidence: 78,
  },
] as const;

const vatRows = [
  { box: "1b", key: "marketing.demoVatRow1b", amount: 340000, vat: 17000 },
  { box: "9", key: "marketing.demoVatRow9", amount: 118000, vat: 5900 },
  { box: "14", key: "marketing.demoVatRow14", amount: null, vat: 11100 },
];

const CHECKLIST = [1, 2, 3, 4, 5];

export default function DemoWorkspace() {
  const { t, locale } = useTranslation();
  const statusLabel = (status: InvoiceStatus) =>
    t[`marketing.status${status[0].toUpperCase()}${status.slice(1)}`];
  const matchLabel = (match: (typeof bankLines)[number]["match"]) =>
    match.kind === "invoice"
      ? match.ref
      : match.kind === "receipt"
        ? formatMessage(t["marketing.demoMatchReceipt"], { number: match.ref })
        : t["marketing.demoMatchExpense"];

  return (
    <MarketingLayout
      titleKey="marketing.seoDemoTitle"
      descriptionKey="marketing.seoDemoDescription"
    >
      <header className="mk-pagehead mk-pagehead--split">
        <div className="mk-container">
          <div>
            <p className="mk-eyebrow">{t["marketing.demoEyebrow"]}</p>
            <h1 className="mk-h1">{t["marketing.demoTitle"]}</h1>
            <p className="mk-lead">{t["marketing.demoLead"]}</p>
          </div>
          <div className="mk-actions">
            <Button asChild size="lg">
              <Link href="/register" data-testid="button-demo-start">
                <T k="pageLabels.createMyWorkspace" />
                <ArrowRight className="rtl:-scale-x-100" aria-hidden="true" />
              </Link>
            </Button>
            <Link href="/help" className="mk-link">
              <T k="pageLabels.viewHelpDocs" />
            </Link>
          </div>
        </div>
      </header>
      <section className="mk-container mk-inner-section">
        <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
          {[
            { key: "marketing.demoKpiReceivables", amount: 16275, icon: FileText },
            { key: "marketing.demoKpiBankMatched", percent: 89, icon: Landmark },
            { key: "marketing.demoKpiVat", amount: 11100, icon: Receipt },
            { key: "marketing.demoKpiCt", amount: 7425, icon: Calculator },
          ].map(({ key, amount, percent, icon: Icon }) => (
            <div key={key} className="relative min-w-0 rounded-xl border bg-card shadow-sm">
              <Icon
                className="pointer-events-none absolute end-4 top-4 z-10 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <StatCard
                className="border-0 bg-transparent shadow-none"
                label={<span className="block whitespace-normal pe-5">{t[key]}</span>}
                value={
                  amount !== undefined ? (
                    <Money amount={amount} />
                  ) : (
                    <span className="money">{`${percent}%`}</span>
                  )
                }
              />
            </div>
          ))}
        </div>

        <div className="mt-6 grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_280px]">
          <section className="min-w-0 overflow-hidden rounded-2xl border bg-card shadow-sm">
            <div className="border-b bg-surface-sunken p-4 sm:px-6 sm:py-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="grid size-10 shrink-0 place-items-center rounded-xl border bg-card text-primary">
                    <Building2 className="size-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold" translate="no">
                      {sampleCompany.name}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {formatMessage(t["marketing.demoTrn"], {
                          trn: sampleCompany.trn,
                          period: sampleCompany.period,
                        })}
                      </span>
                    </p>
                  </div>
                </div>
                <Badge variant="outline" className="w-fit">
                  <T k="pageLabels.demoData" />
                </Badge>
              </div>
            </div>

            <Tabs defaultValue="invoices" className="p-4 sm:p-5">
              <TabsList className="grid h-auto w-full grid-cols-2 gap-1 rounded-xl p-1 sm:grid-cols-4 [&_[role=tab]]:min-h-11 [&_[role=tab]]:whitespace-normal [&_[role=tab]]:rounded-lg">
                <TabsTrigger value="invoices">
                  <T k="pages.invoices" />
                </TabsTrigger>
                <TabsTrigger value="banking">
                  <T k="pageLabels.banking" />
                </TabsTrigger>
                <TabsTrigger value="vat">{t["marketing.demoTabVat"]}</TabsTrigger>
                <TabsTrigger value="ct">{t["marketing.demoTabCt"]}</TabsTrigger>
              </TabsList>

              <TabsContent value="invoices" className="mt-5 space-y-4">
                <div className="hidden overflow-x-auto rounded-xl border lg:block">
                  <Table>
                    <TableHeader className="bg-surface-sunken">
                      <TableRow>
                        <TableHead>
                          <T k="invoices.publicInvoice" />
                        </TableHead>
                        <TableHead>
                          <T k="pages.customer" />
                        </TableHead>
                        <TableHead>{t["marketing.demoColDate"]}</TableHead>
                        <TableHead data-numeric="" className="text-end">
                          {t["marketing.demoColVat"]}
                        </TableHead>
                        <TableHead data-numeric="" className="text-end">
                          <T k="pages.total2" />
                        </TableHead>
                        <TableHead>
                          <T k="banking.common.status" />
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {invoices.map((invoice) => (
                        <TableRow key={invoice.number}>
                          <TableCell className="whitespace-nowrap font-medium tabular-nums" dir="ltr" translate="no">
                            {invoice.number}
                          </TableCell>
                          <TableCell translate="no">{invoice.customer}</TableCell>
                          <TableCell className="whitespace-nowrap">
                            {formatDate(invoice.date, locale)}
                          </TableCell>
                          <MoneyCell amount={invoice.vat} />
                          <MoneyCell amount={invoice.total} />
                          <TableCell>
                            <StatusBadge tone={STATUS_TONE[invoice.status]}>
                              {statusLabel(invoice.status)}
                            </StatusBadge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div className="grid gap-3 lg:hidden">
                  {invoices.map((invoice) => (
                    <div key={invoice.number} className="rounded-lg border p-4">
                      <div className="flex items-start justify-between gap-3">
                        <p className="min-w-0 break-words text-sm font-medium" translate="no">
                          {invoice.customer}
                        </p>
                        <Money amount={invoice.total} className="text-sm font-semibold" />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-muted-foreground">
                          <span dir="ltr" className="tabular-nums">
                            {invoice.number}
                          </span>
                          {" · "}
                          {formatDate(invoice.date, locale)}
                        </p>
                        <StatusBadge tone={STATUS_TONE[invoice.status]}>
                          {statusLabel(invoice.status)}
                        </StatusBadge>
                      </div>
                      <dl className="mt-3 flex items-center justify-between gap-3 border-t pt-2 text-xs">
                        <dt className="text-muted-foreground">{t["marketing.demoColVat"]}</dt>
                        <dd>
                          <Money amount={invoice.vat} />
                        </dd>
                      </dl>
                    </div>
                  ))}
                </div>
              </TabsContent>

              <TabsContent value="banking" className="mt-5 space-y-4">
                <div className="rounded-lg border bg-surface-sunken p-4">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    <p className="text-sm font-medium">
                      <T k="pageLabels.bankCsvStatementImport" />
                    </p>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{t["marketing.bankBody"]}</p>
                </div>
                <div className="divide-hairline rounded-lg border">
                  {bankLines.map((line) => (
                    <div key={`${line.date}-${line.description}`} className="p-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <p className="break-words font-medium" translate="no">
                            {line.description}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {formatDate(line.date, locale)}
                          </p>
                          <p className="mt-1 text-sm">
                            {formatMessage(t["marketing.demoSuggestedMatch"], {
                              match: matchLabel(line.match),
                            })}
                          </p>
                        </div>
                        <Money amount={line.amount} tone="auto" className="font-semibold" />
                      </div>
                      <div className="mt-3 rounded-lg bg-surface-sunken px-3 py-2">
                        <div className="mb-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                          <span>{t["marketing.demoConfidence"]}</span>
                          <span className="money tabular-nums">{`${line.confidence}%`}</span>
                        </div>
                        <Progress
                          value={line.confidence}
                          className="h-1.5"
                          aria-label={t["marketing.demoConfidence"]}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </TabsContent>

              <TabsContent value="vat" className="mt-5 space-y-4">
                <div className="divide-hairline rounded-lg border">
                  {vatRows.map((row) => (
                    <div
                      key={row.box}
                      className={`grid grid-cols-2 items-start gap-3 p-4 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,0.8fr)] ${row.amount === null ? "bg-surface-sunken" : ""}`}
                    >
                      <Badge variant="outline" className="col-start-1 row-start-1 w-fit">
                        {formatMessage(t["marketing.demoBox"], { box: row.box })}
                      </Badge>
                      <p className="col-span-2 col-start-1 row-start-2 text-sm font-medium sm:col-span-1 sm:col-start-2 sm:row-start-1">
                        {t[row.key]}
                      </p>
                      {row.amount !== null && (
                        <dl className="col-start-1 row-start-3 text-sm sm:col-start-3 sm:row-start-1 sm:text-end">
                          <dt className="text-xs text-muted-foreground">
                            {locale === "ar" ? "المبلغ قبل الضريبة" : "Amount before VAT"}
                          </dt>
                          <dd className="mt-1">
                            <Money amount={row.amount} />
                          </dd>
                        </dl>
                      )}
                      <dl className="col-start-2 row-start-3 text-end text-sm sm:col-start-4 sm:row-start-1">
                        <dt className="text-xs text-muted-foreground">
                          {t["marketing.demoColVat"]}
                        </dt>
                        <dd className="mt-1 font-semibold">
                          <Money amount={row.vat} />
                        </dd>
                      </dl>
                    </div>
                  ))}
                </div>
                <Button variant="outline">
                  <Download aria-hidden="true" />
                  {t["marketing.demoVatExport"]}
                </Button>
              </TabsContent>

              <TabsContent value="ct" className="mt-5">
                <div className="grid gap-3 md:grid-cols-3">
                  {[
                    ["marketing.demoCtRevenue", 612000],
                    ["marketing.demoCtExpenses", 154500],
                    ["marketing.demoCtTaxable", 82500],
                  ].map(([key, amount]) => (
                    <div key={key} className="rounded-lg border p-4">
                      <p className="text-small text-muted-foreground">{t[key as string]}</p>
                      <p className="mt-1 text-lg font-semibold tabular-nums">
                        <Money amount={amount as number} />
                      </p>
                    </div>
                  ))}
                </div>
                <div className="mt-4 rounded-lg border bg-surface-sunken p-4">
                  <p className="text-sm font-medium">
                    <T k="pageLabels.corporateTaxSupportSchedule" />
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">{t["marketing.demoCtBody"]}</p>
                </div>
              </TabsContent>
            </Tabs>
          </section>

          <aside className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-1">
            <Card className="rounded-2xl shadow-sm">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <CheckCircle2 className="h-5 w-5 text-success" aria-hidden="true" />
                  <T k="pageLabels.launchChecklist" />
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {CHECKLIST.map((n) => (
                    <li key={n} className="flex items-start gap-3 py-3 text-sm first:pt-0 last:pb-0">
                      <CheckCircle2
                        className="mt-0.5 h-4 w-4 shrink-0 text-success"
                        aria-hidden="true"
                      />
                      <span>{t[`marketing.demoCheck${n}`]}</span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>

            <div className="mk-demo-cta rounded-2xl p-5 shadow-sm">
              <Receipt className="h-6 w-6" aria-hidden="true" />
              <p className="mt-4 font-semibold">
                <T k="pageLabels.wantYourOwnBooksInThisShape" />
              </p>
              <p className="mt-1 text-sm">{t["marketing.demoOwnBody"]}</p>
              <Button asChild variant="outline" className="mt-4">
                <Link href="/register">
                  <T k="pageLabels.startSetup" />
                </Link>
              </Button>
            </div>
          </aside>
        </div>
      </section>
    </MarketingLayout>
  );
}
