import { Fragment, Suspense, lazy, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/ui/page-header";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDate } from "@/lib/format-date";
import { useTranslation } from "@/lib/i18n";
import { enquiryReference } from "@shared/enquiry-reference";

// Loaded only when the dashboard tab opens, so the prospects screen chunk stays small.
const GrowthDashboard = lazy(() => import("./GrowthDashboard"));

// Response shapes of GET /api/internal/growth/prospects and /tasks (platform admin only; the API
// enforces access). Declared here so no value is imported from @shared/schema.
interface ProspectRow {
  id: string;
  legalName: string;
  originalSource: string;
  stage: string;
  nextActionDue: string | null;
  suppressed: boolean;
  contactCount: number;
  createdAt: string;
}
interface TaskRow {
  id: string;
  kind: string;
  status: string;
  prospectName: string | null;
  companyName: string | null;
  dueAt: string;
  lastError: string | null;
  nextAttemptAt: string | null;
}
interface ProspectDetail {
  contacts: Array<{ id: string; fullName: string | null; email: string | null }>;
  touches: Array<{ id: string; source: string }>;
}

const SOURCES = [
  "abc_crm",
  "nr_referral",
  "practice_referral",
  "funnelloop",
  "inbound_form",
  "direct",
  "csv_import",
];
const STAGES = [
  "new",
  "qualified",
  "demo_held",
  "scoped",
  "accepted",
  "payment_cleared",
  "activated",
  "lost",
];
const TASK_STATUSES = [
  "open",
  "in_progress",
  "done",
  "cancelled",
  "skipped_not_applicable",
  "dead",
];

const ALL_FILTER = "all";
const PAGE_SIZE = 50;

/** Pages through a list endpoint with offset; returns de-duplicated rows and the server total. */
function usePagedList<T extends { id: string }>(
  path: string,
  params: URLSearchParams,
  pages: number,
  field: "prospects" | "tasks"
) {
  const results = useQueries({
    queries: Array.from({ length: pages }, (_, i) => {
      const qs = new URLSearchParams(params);
      qs.set("limit", String(PAGE_SIZE));
      qs.set("offset", String(i * PAGE_SIZE));
      return { queryKey: [`${path}?${qs}`] };
    }),
  });
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const r of results) {
    const d = r.data as Record<string, T[]> | undefined;
    for (const row of d?.[field] ?? []) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        rows.push(row);
      }
    }
  }
  const first = results[0];
  const total = (first?.data as { total?: number } | undefined)?.total ?? rows.length;
  return {
    rows,
    total,
    isLoading: first.isLoading,
    isError: first.isError,
    error: first.error,
    refetch: () => void first.refetch(),
    loadingMore: results.slice(1).some((r) => r.isLoading),
  };
}

function ListFooter({
  shown,
  total,
  loading,
  onMore,
}: {
  shown: number;
  total: number;
  loading: boolean;
  onMore: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3" data-testid="list-footer">
      <span className="text-caption">
        {t["growthAdmin.showing"]
          .replace("{shown}", String(shown))
          .replace("{total}", String(total))}
      </span>
      {shown < total && (
        <Button variant="outline" size="sm" disabled={loading} onClick={onMore}>
          {t["growthAdmin.loadMore"]}
        </Button>
      )}
    </div>
  );
}

function ProspectDetailRow({ id }: { id: string }) {
  const { t } = useTranslation();
  const { data, isLoading, isError } = useQuery<ProspectDetail>({
    queryKey: [`/api/internal/growth/prospects/${id}`],
  });
  if (isLoading) return <Skeleton className="h-8 w-full" />;
  if (isError || !data) return <p>{t["growthAdmin.detailFailed"]}</p>;
  const refs = data.touches.filter((x) => x.source === "inbound_form").map((x) => x.id);
  return (
    <div className="grid gap-1 text-caption" data-testid={`prospect-detail-${id}`}>
      {data.contacts.map((c) => (
        <div key={c.id}>
          {c.fullName ?? ""} {c.email ?? ""}
        </div>
      ))}
      {refs.length > 0 && (
        <div>
          {t["growthAdmin.enquiryRef"]}: {refs.map(enquiryReference).join(", ")}
        </div>
      )}
    </div>
  );
}

function ProspectsPanel() {
  const { t, locale } = useTranslation();
  const [stage, setStage] = useState("");
  const [source, setSource] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [pages, setPages] = useState(1);
  const qs = new URLSearchParams();
  if (stage) qs.set("stage", stage);
  if (source) qs.set("source", source);
  if (search.trim()) qs.set("q", search.trim());
  const list = usePagedList<ProspectRow>("/api/internal/growth/prospects", qs, pages, "prospects");
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2">
        <Input
          type="search"
          className="max-w-64"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPages(1);
          }}
          placeholder={t["growthAdmin.search"]}
          aria-label={t["growthAdmin.search"]}
        />
        <Select
          value={stage || ALL_FILTER}
          onValueChange={(value) => {
            setStage(value === ALL_FILTER ? "" : value);
            setPages(1);
          }}
        >
          <SelectTrigger
            className="w-full sm:w-[200px]"
            aria-label={t["growthAdmin.col.stage"]}
            data-testid="filter-stage"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_FILTER}>{t["growthAdmin.allStages"]}</SelectItem>
            {STAGES.map((s) => (
              <SelectItem key={s} value={s}>
                {t[`growthAdmin.stage.${s}`]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={source || ALL_FILTER}
          onValueChange={(value) => {
            setSource(value === ALL_FILTER ? "" : value);
            setPages(1);
          }}
        >
          <SelectTrigger
            className="w-full sm:w-[200px]"
            aria-label={t["growthAdmin.col.source"]}
            data-testid="filter-source"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_FILTER}>{t["growthAdmin.allSources"]}</SelectItem>
            {SOURCES.map((s) => (
              <SelectItem key={s} value={s}>
                {t[`growthAdmin.source.${s}`]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {list.isError ? (
        <LoadErrorState error={list.error} onRetry={list.refetch} />
      ) : list.isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : !list.rows.length ? (
        <p data-testid="prospects-empty">{t["growthAdmin.noProspects"]}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t["growthAdmin.col.name"]}</TableHead>
              <TableHead>{t["growthAdmin.col.source"]}</TableHead>
              <TableHead>{t["growthAdmin.col.stage"]}</TableHead>
              <TableHead>{t["growthAdmin.col.nextDue"]}</TableHead>
              <TableHead>{t["growthAdmin.col.created"]}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.map((p) => (
              <Fragment key={p.id}>
                <TableRow data-testid={`prospect-row-${p.id}`}>
                  <TableCell>
                    {p.legalName}
                    {p.suppressed && (
                      <Badge variant="outline" className="ms-2">
                        {t["growthAdmin.suppressed"]}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {t[`growthAdmin.source.${p.originalSource}`] ?? p.originalSource}
                  </TableCell>
                  <TableCell>{t[`growthAdmin.stage.${p.stage}`] ?? p.stage}</TableCell>
                  <TableCell>
                    {p.nextActionDue ? formatDate(p.nextActionDue, locale) : "-"}
                  </TableCell>
                  <TableCell>{formatDate(p.createdAt, locale)}</TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-expanded={open === p.id}
                      onClick={() => setOpen(open === p.id ? null : p.id)}
                    >
                      {t["growthAdmin.details"]}
                    </Button>
                  </TableCell>
                </TableRow>
                {open === p.id && (
                  <TableRow>
                    <TableCell colSpan={6}>
                      <ProspectDetailRow id={p.id} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
      {!list.isError && !list.isLoading && list.rows.length > 0 && (
        <ListFooter
          shown={list.rows.length}
          total={list.total}
          loading={list.loadingMore}
          onMore={() => setPages((n) => n + 1)}
        />
      )}
    </div>
  );
}

function TasksPanel() {
  const { t, locale } = useTranslation();
  const [status, setStatus] = useState("");
  const [pages, setPages] = useState(1);
  const qs = new URLSearchParams();
  if (status) qs.set("status", status);
  const list = usePagedList<TaskRow>("/api/internal/growth/tasks", qs, pages, "tasks");
  return (
    <div className="grid gap-4">
      <Select
        value={status || ALL_FILTER}
        onValueChange={(value) => {
          setStatus(value === ALL_FILTER ? "" : value);
          setPages(1);
        }}
      >
        <SelectTrigger
          className="w-full sm:w-[200px]"
          aria-label={t["growthAdmin.col.status"]}
          data-testid="filter-task-status"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_FILTER}>{t["growthAdmin.allStatuses"]}</SelectItem>
          {TASK_STATUSES.map((s) => (
            <SelectItem key={s} value={s}>
              {t[`growthAdmin.taskStatus.${s}`]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {list.isError ? (
        <LoadErrorState error={list.error} onRetry={list.refetch} />
      ) : list.isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : !list.rows.length ? (
        <p data-testid="tasks-empty">{t["growthAdmin.noTasks"]}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t["growthAdmin.col.type"]}</TableHead>
              <TableHead>{t["growthAdmin.col.for"]}</TableHead>
              <TableHead>{t["growthAdmin.col.status"]}</TableHead>
              <TableHead>{t["growthAdmin.col.due"]}</TableHead>
              <TableHead>{t["growthAdmin.col.blocked"]}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.map((k) => (
              <TableRow key={k.id} data-testid={`task-row-${k.id}`}>
                <TableCell>{t[`growthAdmin.taskKind.${k.kind}`] ?? k.kind}</TableCell>
                <TableCell>{k.prospectName ?? k.companyName ?? "-"}</TableCell>
                <TableCell>{t[`growthAdmin.taskStatus.${k.status}`] ?? k.status}</TableCell>
                <TableCell>{formatDate(k.dueAt, locale)}</TableCell>
                <TableCell className="max-w-48 truncate" title={k.lastError ?? undefined}>
                  {k.lastError ? (t[`growthAdmin.blocked.${k.lastError}`] ?? k.lastError) : "-"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {!list.isError && !list.isLoading && list.rows.length > 0 && (
        <ListFooter
          shown={list.rows.length}
          total={list.total}
          loading={list.loadingMore}
          onMore={() => setPages((n) => n + 1)}
        />
      )}
    </div>
  );
}

/** NR platform staff only: prospects (incl. website enquiries) and growth tasks, read-only. */
export default function GrowthProspects() {
  const { t } = useTranslation();
  return (
    <div className="grid gap-6">
      <PageHeader
        eyebrow={t["pages.eyebrowAdmin"]}
        title={t["growthAdmin.title"]}
        description={t["growthAdmin.description"]}
      />
      <Tabs defaultValue="prospects">
        <TabsList>
          <TabsTrigger value="prospects">{t["growthAdmin.tabProspects"]}</TabsTrigger>
          <TabsTrigger value="tasks">{t["growthAdmin.tabTasks"]}</TabsTrigger>
          <TabsTrigger value="dashboard">{t["growthAdmin.tabDashboard"]}</TabsTrigger>
        </TabsList>
        <TabsContent value="prospects">
          <ProspectsPanel />
        </TabsContent>
        <TabsContent value="tasks">
          <TasksPanel />
        </TabsContent>
        <TabsContent value="dashboard">
          <Suspense fallback={<Skeleton className="h-32 w-full" />}>
            <GrowthDashboard />
          </Suspense>
        </TabsContent>
      </Tabs>
    </div>
  );
}
