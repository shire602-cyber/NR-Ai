import { T } from "@/components/layout/T";
import { commsSendOutcome, queuedBodyKey } from "./commsSendOutcome";
import { CommStatusBadge } from "./CommStatusBadge";
import type { CommStatus } from "./commsStatus";
import { recipientForClient } from "./commsRecipient";
import { PageHeader } from "@/components/ui/page-header";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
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
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useTranslation, translateNow, formatMessage } from "@/lib/i18n";
import { formatDate } from "@/lib/format-date";
import { fillTemplatePlaceholders } from "@/lib/template-placeholders";
import {
  Mail,
  MessageCircle,
  Send,
  FileText,
  Zap,
  CheckCircle,
  XCircle,
  Inbox,
  Plus,
  Eye,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

type CommChannel = "email" | "whatsapp" | "sms";

interface Communication {
  id: string;
  companyId: string;
  companyName: string;
  userId: string | null;
  channel: CommChannel;
  direction: "inbound" | "outbound";
  recipientEmail: string | null;
  recipientPhone: string | null;
  subject: string | null;
  body: string;
  status: CommStatus;
  templateType: string | null;
  sentAt: string;
  createdAt: string;
}

interface CommsLog {
  data: Communication[];
  total: number;
  page: number;
  limit: number;
}

interface Template {
  id: string;
  name: string;
  channel: CommChannel;
  templateType: string;
  subjectTemplate: string | null;
  bodyTemplate: string;
  language: string;
  isActive: boolean;
}

interface ClientOption {
  id: string;
  name: string;
  contactEmail: string | null;
  contactPhone: string | null;
}

interface BulkPreviewItem {
  companyId: string;
  companyName: string;
  contactEmail: string | null;
  dueDate: string;
}

interface BulkResult {
  sent: number;
  failed: number;
  results: { companyId: string; companyName: string; sent: boolean; note?: string }[];
}

// ─── Default templates for first-time seeding ────────────────────────────────

const SEED_TEMPLATES = [
  {
    name: "VAT Reminder (5 Days)",
    channel: "email" as CommChannel,
    templateType: "vat_reminder",
    subjectTemplate: "VAT Return Reminder — Due [date]",
    bodyTemplate:
      "Dear [company],\n\nYour VAT return is due on [date]. Please ensure all documents are submitted to our team promptly.\n\nKind regards,\nNR Accounting Team",
    language: "en",
    isActive: true,
  },
  {
    name: "VAT Overdue",
    channel: "email" as CommChannel,
    templateType: "vat_reminder",
    subjectTemplate: "Urgent: VAT Filing Overdue",
    bodyTemplate:
      "Dear [company],\n\nYour VAT filing is now overdue. Please contact us immediately to avoid penalties.\n\nKind regards,\nNR Accounting Team",
    language: "en",
    isActive: true,
  },
  {
    name: "Document Request",
    channel: "email" as CommChannel,
    templateType: "document_request",
    subjectTemplate: "Documents Required for [period]",
    bodyTemplate:
      "Dear [company],\n\nWe need the following documents for [period]:\n- Bank statements\n- Receipts\n- Invoices\n\nPlease upload them to your client portal or send them to us.\n\nKind regards,\nNR Accounting Team",
    language: "en",
    isActive: true,
  },
  {
    name: "Invoice Delivery",
    channel: "email" as CommChannel,
    templateType: "invoice",
    subjectTemplate: "Invoice [number] for [amount]",
    bodyTemplate:
      "Dear [company],\n\nPlease find attached your invoice [number] for [amount].\n\nPayment is due within 30 days.\n\nKind regards,\nNR Accounting Team",
    language: "en",
    isActive: true,
  },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function ChannelIcon({ channel }: { channel: CommChannel }) {
  if (channel === "email") return <Mail className="h-4 w-4 text-info" />;
  if (channel === "whatsapp") return <MessageCircle className="h-4 w-4 text-success" />;
  return <MessageCircle className="h-4 w-4 text-muted-foreground" />;
}

function formatRelativeTime(dateStr: string, t: Record<string, string>, locale: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t["firmOps.agoJustNow"];
  if (mins < 60) return formatMessage(t["firmOps.agoMinutes"], { n: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return formatMessage(t["firmOps.agoHours"], { n: hrs });
  const days = Math.floor(hrs / 24);
  if (days < 7) return formatMessage(t["firmOps.agoDays"], { n: days });
  return formatDate(dateStr, locale);
}

// ─── Inbox Tab ────────────────────────────────────────────────────────────────

function InboxTab() {
  const { t, locale } = useTranslation();
  const [filterCompany, setFilterCompany] = useState("");
  const [filterChannel, setFilterChannel] = useState("");
  const [page, setPage] = useState(1);

  const params = new URLSearchParams({ page: String(page), limit: "50" });
  if (filterCompany) params.set("companyId", filterCompany);
  if (filterChannel) params.set("channel", filterChannel);

  const { data, isLoading } = useQuery<CommsLog>({
    queryKey: ["/api/firm/comms/log", filterCompany, filterChannel, page],
    queryFn: () => apiRequest("GET", `/api/firm/comms/log?${params}`),
  });

  const { data: clients } = useQuery<ClientOption[]>({
    queryKey: ["/api/firm/clients"],
  });

  const comms = data?.data ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.ceil(total / 50);

  return (
    <div className="space-y-4">
      <div className="flex gap-3 flex-wrap">
        <Select
          value={filterCompany || "all"}
          onValueChange={(v) => {
            setFilterCompany(v === "all" ? "" : v);
            setPage(1);
          }}
        >
          <SelectTrigger className="w-48" aria-label={t["firmOps.ariaCommsClient"]}>
            <SelectValue placeholder={t["firmOps.commsAllClients"]} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t["firmOps.commsAllClients"]}</SelectItem>
            {clients?.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={filterChannel || "all"}
          onValueChange={(v) => {
            setFilterChannel(v === "all" ? "" : v);
            setPage(1);
          }}
        >
          <SelectTrigger className="w-36" aria-label={t["firmOps.ariaCommsChannel"]}>
            <SelectValue placeholder={t["firmOps.commsAllChannels"]} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t["firmOps.commsAllChannels"]}</SelectItem>
            <SelectItem value="email">{t.email}</SelectItem>
            <SelectItem value="whatsapp">{t.whatsapp}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-8 text-center text-muted-foreground">{t.loading}</div>
          ) : comms.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground">
              <Inbox className="h-8 w-8 mx-auto mb-2 opacity-40" />
              <p>{t.noCommsYet}</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.channel}</TableHead>
                    <TableHead>{t.client}</TableHead>
                    <TableHead>{t["firmOps.commsSubjectPreview"]}</TableHead>
                    <TableHead>{t.status}</TableHead>
                    <TableHead>{t.date}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {comms.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <ChannelIcon channel={c.channel} />
                          <span className="text-xs text-muted-foreground capitalize">
                            {c.channel}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="font-medium">{c.companyName}</TableCell>
                      <TableCell className="max-w-xs">
                        <div className="truncate text-sm">{c.subject || c.body.slice(0, 60)}</div>
                        {c.recipientEmail && (
                          <div className="text-xs text-muted-foreground">{c.recipientEmail}</div>
                        )}
                      </TableCell>
                      <TableCell>
                        <CommStatusBadge status={c.status} />
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                        {formatRelativeTime(c.sentAt, t, locale)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>{total} total</span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              <T k="pages.previous" />
            </Button>
            <span className="px-2 py-1">
              Page {page} / {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              {t["firmOps.commsNext"]}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Compose Tab ──────────────────────────────────────────────────────────────

function ComposeTab({ whatsappConfigured = false }: { whatsappConfigured?: boolean } = {}) {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [channel, setChannel] = useState<"email" | "whatsapp">("email");
  const [companyId, setCompanyId] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState("");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  const { data: clients } = useQuery<ClientOption[]>({
    queryKey: ["/api/firm/clients"],
  });

  const { data: templates } = useQuery<Template[]>({
    queryKey: ["/api/firm/comms/templates"],
  });

  const emailTemplates = templates?.filter((t) => t.channel === "email") ?? [];
  const waTemplates = templates?.filter((t) => t.channel === "whatsapp") ?? [];
  const activeTemplates = channel === "email" ? emailTemplates : waTemplates;

  const sendMutation = useMutation({
    mutationFn: (data: Record<string, string>) =>
      apiRequest(
        "POST",
        channel === "email" ? "/api/firm/comms/send-email" : "/api/firm/comms/send-whatsapp",
        data
      ),
    onSuccess: (
      res: {
        success: boolean;
        note?: string;
        deliveryStatus?: string;
        duplicate?: boolean;
      },
      variables
    ) => {
      queryClient.invalidateQueries({ queryKey: ["/api/firm/comms/log"] });
      const outcome = commsSendOutcome(res);
      if (outcome === "sent") {
        toast({ title: t["firmComms.messageSent"] });
      } else if (outcome === "queued") {
        // The outbox holds the mail and will deliver it; resending would only duplicate it.
        toast({ title: t["firmComms.queuedForDelivery"], description: t[queuedBodyKey(res)] });
      } else {
        // The server note is English; show a translated description instead.
        toast({
          title: translateNow("toasts.loggedNotSent"),
          description:
            channel === "whatsapp"
              ? t["firmComms.whatsappBusinessApiIntegrationIs"]
              : t["firmComms.emailNotDelivered"],
          variant: "destructive",
        });
      }
      if (variables.companyId === companyId) {
        setBody("");
        setSubject("");
        setSelectedTemplate("");
      }
    },
    onError: (e: any) => {
      toast({ variant: "destructive", title: t.error, description: e?.message });
    },
  });

  function applyTemplate(templateId: string) {
    const tmpl = templates?.find((t) => t.id === templateId);
    if (!tmpl) return;
    setSelectedTemplate(templateId);
    const client = clients?.find((c) => c.id === companyId);
    const fill = (text: string) =>
      fillTemplatePlaceholders(text, { company: client?.name, date: new Date() }, locale);
    if (tmpl.subjectTemplate) setSubject(fill(tmpl.subjectTemplate));
    setBody(fill(tmpl.bodyTemplate));
  }

  function handleClientChange(id: string) {
    if (!id || id === companyId) return;
    setCompanyId(id);
    const client = clients?.find((c) => c.id === id);
    const recipient = recipientForClient(client);
    setRecipientEmail(recipient.email);
    setRecipientPhone(recipient.phone);
    // Switching from a client clears the draft written for it; the first pick keeps what was typed.
    if (companyId) {
      setBody("");
      setSubject("");
      setSelectedTemplate("");
    }
  }

  function handleSend() {
    if (channel === "whatsapp" && !whatsappConfigured) return;
    if (!companyId)
      return toast({ variant: "destructive", title: t["firmComms.selectAClientFirst"] });
    if (!body.trim())
      return toast({ variant: "destructive", title: t["firmComms.messageBodyIsRequired"] });
    if (channel === "email" && !recipientEmail)
      return toast({ variant: "destructive", title: t["firmComms.recipientEmailIsRequired"] });
    if (channel === "whatsapp" && !recipientPhone)
      return toast({ variant: "destructive", title: t["firmComms.recipientPhoneIsRequired"] });

    const payload: Record<string, string> = { companyId, body };
    if (channel === "email") {
      payload.recipientEmail = recipientEmail;
      payload.subject = subject;
    } else {
      payload.recipientPhone = recipientPhone;
    }

    sendMutation.mutate(payload);
  }

  return (
    <div className="max-w-2xl space-y-5">
      {/* Channel toggle */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant={channel === "email" ? "default" : "outline"}
          size="sm"
          onClick={() => setChannel("email")}
        >
          <Mail className="h-4 w-4 me-1.5" />
          {t.sendEmail}
        </Button>
        <div className="inline-flex items-center gap-2">
          <Button
            variant={channel === "whatsapp" ? "default" : "outline"}
            size="sm"
            disabled={!whatsappConfigured}
            aria-describedby={!whatsappConfigured ? "whatsapp-not-connected-hint" : undefined}
            onClick={() => setChannel("whatsapp")}
          >
            <MessageCircle className="h-4 w-4 me-1.5" />
            {t.sendWhatsApp}
          </Button>
          {!whatsappConfigured && (
            <span
              id="whatsapp-not-connected-hint"
              className="text-xs text-muted-foreground"
              data-testid="whatsapp-not-connected-hint"
            >
              {t["firmComms.notConnected"]}
            </span>
          )}
        </div>
      </div>

      {/* Client */}
      <div className="space-y-1.5">
        <Label>{t.selectClient}</Label>
        <Select value={companyId} onValueChange={handleClientChange}>
          <SelectTrigger>
            <SelectValue placeholder={t.selectClient} />
          </SelectTrigger>
          <SelectContent>
            {clients?.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Template */}
      {activeTemplates.length > 0 && (
        <div className="space-y-1.5">
          <Label>{t.selectTemplate}</Label>
          <Select value={selectedTemplate} onValueChange={applyTemplate}>
            <SelectTrigger>
              <SelectValue placeholder={t.selectTemplate} />
            </SelectTrigger>
            <SelectContent>
              {activeTemplates.map((tmpl) => (
                <SelectItem key={tmpl.id} value={tmpl.id}>
                  {tmpl.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Recipient */}
      {channel === "email" ? (
        <>
          <div className="space-y-1.5">
            <Label>{t["firmOps.commsRecipientEmail"]}</Label>
            <Input
              type="email"
              value={recipientEmail}
              onChange={(e) => setRecipientEmail(e.target.value)}
              placeholder="client@example.com"
            />
          </div>
          <div className="space-y-1.5">
            <Label>
              <T k="pages.subject" />
            </Label>
            <Input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder={t["firmOps.commsSubjectPlaceholder"]}
            />
          </div>
        </>
      ) : (
        <div className="space-y-1.5">
          <Label>{t.recipient} (phone)</Label>
          <Input
            value={recipientPhone}
            onChange={(e) => setRecipientPhone(e.target.value)}
            placeholder="+971 50 000 0000"
          />
        </div>
      )}

      {/* Body */}
      <div className="space-y-1.5">
        <Label>
          <T k="pages.message" />
        </Label>
        <Textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={6}
          placeholder={t["firmComms.enterYourMessageHere"]}
          className="resize-none"
        />
      </div>

      <Button
        onClick={handleSend}
        disabled={sendMutation.isPending || (channel === "whatsapp" && !whatsappConfigured)}
      >
        <Send className="h-4 w-4 me-1.5" />
        {sendMutation.isPending ? t.loading : channel === "whatsapp" ? t.sendWhatsApp : t.sendEmail}
      </Button>

      {channel === "whatsapp" && !whatsappConfigured && (
        <p className="text-xs text-muted-foreground mt-1">
          {t["firmComms.whatsappBusinessApiIntegrationIs"]}
        </p>
      )}
    </div>
  );
}

// ─── Templates Tab ────────────────────────────────────────────────────────────

function TemplatesTab() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [editTemplate, setEditTemplate] = useState<Partial<Template> | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const { data: templates, isLoading } = useQuery<Template[]>({
    queryKey: ["/api/firm/comms/templates"],
  });

  const saveMutation = useMutation({
    mutationFn: (data: Partial<Template>) => apiRequest("POST", "/api/firm/comms/templates", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/firm/comms/templates"] });
      toast({ title: t.templateSaved });
      setDialogOpen(false);
      setEditTemplate(null);
    },
    onError: (e: any) => {
      toast({ variant: "destructive", title: t.error, description: e?.message });
    },
  });

  const seedMutation = useMutation({
    mutationFn: async () => {
      for (const tmpl of SEED_TEMPLATES) {
        await apiRequest("POST", "/api/firm/comms/templates", tmpl);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/firm/comms/templates"] });
      toast({ title: t["firmComms.defaultTemplatesAdded"] });
    },
  });

  function openNew() {
    setEditTemplate({
      name: "",
      channel: "email",
      templateType: "custom",
      subjectTemplate: "",
      bodyTemplate: "",
      language: "en",
      isActive: true,
    });
    setDialogOpen(true);
  }

  function openEdit(tmpl: Template) {
    setEditTemplate({ ...tmpl });
    setDialogOpen(true);
  }

  function handleSave() {
    if (!editTemplate?.name || !editTemplate?.bodyTemplate) {
      return toast({ variant: "destructive", title: t["firmComms.nameAndBodyAreRequired"] });
    }
    saveMutation.mutate(editTemplate);
  }

  const templateTypeLabel: Record<string, string> = {
    vat_reminder: "VAT Reminder",
    invoice: "Invoice",
    document_request: "Document Request",
    payment_confirmation: "Payment Confirmation",
    custom: "Custom",
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-muted-foreground">
          {formatMessage(t["firmOps.commsTemplateCount"], { count: templates?.length ?? 0 })}
        </p>
        <div className="flex gap-2">
          {(templates?.length ?? 0) === 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => seedMutation.mutate()}
              disabled={seedMutation.isPending}
            >
              <Zap className="h-4 w-4 me-1.5" />
              {seedMutation.isPending ? t.loading : t["firmComms.addDefaults"]}
            </Button>
          )}
          <Button size="sm" onClick={openNew}>
            <Plus className="h-4 w-4 me-1.5" />
            {t.addTemplate}
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-8 text-center text-muted-foreground">{t.loading}</div>
          ) : (templates?.length ?? 0) === 0 ? (
            <div className="p-8 text-center text-muted-foreground">
              <FileText className="h-8 w-8 mx-auto mb-2 opacity-40" />
              <p>{t.noTemplates}</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.templateName}</TableHead>
                    <TableHead>{t.channel}</TableHead>
                    <TableHead>{t["firmOps.colType"]}</TableHead>
                    <TableHead>
                      <T k="pages.language" />
                    </TableHead>
                    <TableHead>{t.status}</TableHead>
                    <TableHead>{t.actions}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {templates?.map((tmpl) => (
                    <TableRow key={tmpl.id}>
                      <TableCell className="font-medium">{tmpl.name}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <ChannelIcon channel={tmpl.channel} />
                          <span className="capitalize">{tmpl.channel}</span>
                        </div>
                      </TableCell>
                      <TableCell>
                        {templateTypeLabel[tmpl.templateType] ?? tmpl.templateType}
                      </TableCell>
                      <TableCell className="uppercase">{tmpl.language}</TableCell>
                      <TableCell>
                        <Badge variant={tmpl.isActive ? "default" : "secondary"}>
                          {tmpl.isActive ? "Active" : t.inactive}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Button variant="ghost" size="sm" onClick={() => openEdit(tmpl)}>
                          {t.edit}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Edit dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editTemplate?.id ? t.editTemplate : t.addTemplate}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>{t.templateName}</Label>
              <Input
                value={editTemplate?.name ?? ""}
                onChange={(e) => setEditTemplate((p) => ({ ...p, name: e.target.value }))}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>{t.channel}</Label>
                <Select
                  value={editTemplate?.channel ?? "email"}
                  onValueChange={(v) =>
                    setEditTemplate((p) => ({ ...p, channel: v as CommChannel }))
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="email">
                      <T k="pages.email" />
                    </SelectItem>
                    <SelectItem value="whatsapp">
                      <T k="pages.whatsapp" />
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>{t["firmOps.colType"]}</Label>
                <Select
                  value={editTemplate?.templateType ?? "custom"}
                  onValueChange={(v) => setEditTemplate((p) => ({ ...p, templateType: v }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="vat_reminder">
                      <T k="pages.vatReminder" />
                    </SelectItem>
                    <SelectItem value="invoice">
                      <T k="pages.invoice" />
                    </SelectItem>
                    <SelectItem value="document_request">
                      <T k="pages.documentRequest" />
                    </SelectItem>
                    <SelectItem value="payment_confirmation">
                      <T k="pages.paymentConfirmation" />
                    </SelectItem>
                    <SelectItem value="custom">
                      <T k="pages.custom" />
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {editTemplate?.channel === "email" && (
              <div className="space-y-1.5">
                <Label>{t.subjectTemplate}</Label>
                <Input
                  value={editTemplate?.subjectTemplate ?? ""}
                  onChange={(e) =>
                    setEditTemplate((p) => ({ ...p, subjectTemplate: e.target.value }))
                  }
                  placeholder={t["firmOps.commsSubjectTplPlaceholder"]}
                />
              </div>
            )}
            <div className="space-y-1.5">
              <Label>{t.templateBody}</Label>
              <Textarea
                rows={5}
                value={editTemplate?.bodyTemplate ?? ""}
                onChange={(e) => setEditTemplate((p) => ({ ...p, bodyTemplate: e.target.value }))}
                className="resize-none"
              />
              <p className="text-xs text-muted-foreground">
                Use [company], [date], [period], [number], [amount] as placeholders.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              {t.cancel}
            </Button>
            <Button onClick={handleSave} disabled={saveMutation.isPending}>
              {saveMutation.isPending ? t.loading : t.save}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ─── Bulk Actions Tab ─────────────────────────────────────────────────────────

function BulkActionsTab() {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [daysAhead, setDaysAhead] = useState(7);
  const [preview, setPreview] = useState<BulkPreviewItem[] | null>(null);

  const previewMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/firm/comms/bulk-remind", { daysAhead, dryRun: true }),
    onSuccess: (res: { preview: BulkPreviewItem[]; count: number }) => {
      setPreview(res.preview);
    },
    onError: (e: any) => {
      toast({ variant: "destructive", title: t.error, description: e?.message });
    },
  });

  const sendMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/firm/comms/bulk-remind", { daysAhead, dryRun: false }),
    onSuccess: (res: BulkResult) => {
      queryClient.invalidateQueries({ queryKey: ["/api/firm/comms/log"] });
      toast({
        title: formatMessage(translateNow("toasts.sentFailed"), {
          bulkRemindSuccess: t.bulkRemindSuccess,
          sent: res.sent,
          failed: res.failed,
        }),
      });
      setPreview(null);
    },
    onError: (e: any) => {
      toast({ variant: "destructive", title: t.error, description: e?.message });
    },
  });

  return (
    <div className="space-y-6 max-w-2xl">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Zap className="h-4 w-4 text-warning" />
            {t.sendVatReminders}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">{t.vatRemindersPreview}</p>

          <div className="flex items-center gap-3">
            <Label className="whitespace-nowrap">{t.daysAhead}:</Label>
            <Select
              value={String(daysAhead)}
              onValueChange={(v) => {
                setDaysAhead(Number(v));
                setPreview(null);
              }}
            >
              <SelectTrigger className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[3, 5, 7, 10, 14, 30].map((d) => (
                  <SelectItem key={d} value={String(d)}>
                    {formatMessage(t["firmOps.commsDays"], { n: d })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => previewMutation.mutate()}
              disabled={previewMutation.isPending}
            >
              <Eye className="h-4 w-4 me-1.5" />
              {previewMutation.isPending ? t.loading : t.previewReminders}
            </Button>
            {preview !== null && preview.length > 0 && (
              <Button onClick={() => sendMutation.mutate()} disabled={sendMutation.isPending}>
                <Send className="h-4 w-4 me-1.5" />
                {sendMutation.isPending ? t.loading : `${t.sendReminders} (${preview.length})`}
              </Button>
            )}
          </div>

          {preview !== null && (
            <div className="rounded-md border">
              {preview.length === 0 ? (
                <div className="p-4 text-sm text-muted-foreground text-center">
                  {t.noClientsFound}
                </div>
              ) : (
                <>
                  <div className="px-3 py-2 bg-muted/50 text-xs text-muted-foreground border-b">
                    {t.previewNote} — {preview.length} client{preview.length !== 1 ? "s" : ""} will
                    be contacted
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          <T k="pages.client" />
                        </TableHead>
                        <TableHead>{t.recipient}</TableHead>
                        <TableHead>
                          <T k="pages.vatDue" />
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {preview.map((item) => (
                        <TableRow key={item.companyId}>
                          <TableCell className="font-medium">{item.companyName}</TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {item.contactEmail ? (
                              <span className="flex items-center gap-1">
                                <CheckCircle className="h-3 w-3 text-success" />
                                {item.contactEmail}
                              </span>
                            ) : (
                              <span className="flex items-center gap-1 text-destructive">
                                <XCircle className="h-3 w-3" />
                                <T k="pages.noEmail" />
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-sm">
                            {formatDate(item.dueDate, locale)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function FirmComms() {
  const { t } = useTranslation();

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Firm"
        title={t.communicationsHub}
        description={t["firmComms.sendEmailsManageTemplatesAnd"]}
      />

      <Tabs defaultValue="inbox">
        <div className="overflow-x-auto">
          <TabsList className="w-max">
            <TabsTrigger value="inbox" className="flex items-center gap-1.5">
              <Inbox className="h-4 w-4" />
              {t.inbox}
            </TabsTrigger>
            <TabsTrigger value="compose" className="flex items-center gap-1.5">
              <Send className="h-4 w-4" />
              {t.compose}
            </TabsTrigger>
            <TabsTrigger value="templates" className="flex items-center gap-1.5">
              <FileText className="h-4 w-4" />
              {t.templates}
            </TabsTrigger>
            <TabsTrigger value="bulk" className="flex items-center gap-1.5">
              <Zap className="h-4 w-4" />
              {t.bulkActions}
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="mt-6">
          <TabsContent value="inbox">
            <InboxTab />
          </TabsContent>
          <TabsContent value="compose">
            <ComposeTab />
          </TabsContent>
          <TabsContent value="templates">
            <TemplatesTab />
          </TabsContent>
          <TabsContent value="bulk">
            <BulkActionsTab />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
