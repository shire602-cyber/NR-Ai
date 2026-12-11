import { Fragment } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useTranslation } from "@/lib/i18n";
import { COMPANY_ROLES, COMPANY_ROLE_LABELS, roleHasPermission, type Permission } from "@/lib/auth";
import { Check, X } from "lucide-react";

type Bilingual = { en: string; ar: string };

/** Shown in the permissions matrix; keys come from shared/permissions.ts. */
const PERMISSION_LABELS: Record<Permission, Bilingual> = {
  "reports.read": { en: "View records and reports", ar: "عرض السجلات والتقارير" },
  "documents.write": { en: "Create and edit documents", ar: "إنشاء المستندات وتعديلها" },
  "documents.approve": { en: "Approve documents", ar: "اعتماد المستندات" },
  "ledger.post": { en: "Post to the ledger", ar: "الترحيل إلى دفتر الأستاذ" },
  "payments.release": { en: "Release payments", ar: "إصدار المدفوعات" },
  "payroll.manage": { en: "Manage payroll", ar: "إدارة الرواتب" },
  "payroll.approve": { en: "Approve payroll", ar: "اعتماد الرواتب" },
  "tax.submit": { en: "Submit tax returns", ar: "تقديم الإقرارات الضريبية" },
  "settings.company": { en: "Company settings", ar: "إعدادات الشركة" },
  // Listed in the type but no route deletes a company, so the matrix does not show it.
  "company.delete": { en: "Delete the company", ar: "حذف الشركة" },
  "team.manage": { en: "Manage team members", ar: "إدارة أعضاء الفريق" },
  "billing.manage": { en: "Manage billing", ar: "إدارة الفوترة" },
  "backups.manage": { en: "Backups and restore", ar: "النسخ الاحتياطي والاستعادة" },
  "period.lock": { en: "Lock periods", ar: "إقفال الفترات" },
  "period.unlock": { en: "Unlock periods", ar: "فتح الفترات المقفلة" },
  "migration.approve": { en: "Approve data migrations", ar: "اعتماد ترحيل البيانات" },
  "claims.read_all": {
    en: "List and summarise all expense claims",
    ar: "عرض قائمة وملخص جميع مطالبات المصروفات",
  },
};

/** The 17 permissions under four headings (display order only; the permission set is unchanged). */
const PERMISSION_GROUPS: { heading: Bilingual; permissions: Permission[] }[] = [
  {
    heading: { en: "Records and documents", ar: "السجلات والمستندات" },
    permissions: [
      "reports.read",
      "documents.write",
      "documents.approve",
      "ledger.post",
      "claims.read_all",
    ],
  },
  {
    heading: { en: "Money, payroll and tax", ar: "الأموال والرواتب والضرائب" },
    permissions: [
      "payments.release",
      "payroll.manage",
      "payroll.approve",
      "tax.submit",
      "period.lock",
      "period.unlock",
    ],
  },
  {
    heading: { en: "Company and team", ar: "الشركة والفريق" },
    permissions: ["settings.company", "team.manage", "billing.manage"],
  },
  {
    heading: { en: "Data and backups", ar: "البيانات والنسخ الاحتياطي" },
    permissions: ["backups.manage", "migration.approve"],
  },
];

/** Role-by-permission matrix; loaded on demand the first time the dialog is opened. */
export default function PermissionsMatrixDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, locale } = useTranslation();
  const tr = (b: Bilingual) => (locale === "ar" ? b.ar : b.en);
  const roleLabel = (role: (typeof COMPANY_ROLES)[number]) =>
    tr(COMPANY_ROLE_LABELS[role] ?? COMPANY_ROLE_LABELS.employee);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t["pages.teamPermissionsMatrix"]}</DialogTitle>
          <DialogDescription>{t["pages.teamAvailablePermissionsForEachRole"]}</DialogDescription>
        </DialogHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{locale === "ar" ? "الصلاحية" : "Permission"}</TableHead>
                {COMPANY_ROLES.map((role) => (
                  <TableHead key={role} className="text-center">
                    {roleLabel(role)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {PERMISSION_GROUPS.map((group) => (
                <Fragment key={group.heading.en}>
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableCell
                      colSpan={COMPANY_ROLES.length + 1}
                      className="py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      {tr(group.heading)}
                    </TableCell>
                  </TableRow>
                  {group.permissions.map((permission) => (
                    <TableRow key={permission}>
                      <TableCell className="font-medium">
                        {tr(PERMISSION_LABELS[permission])}
                      </TableCell>
                      {COMPANY_ROLES.map((role) => (
                        <TableCell key={role} className="text-center">
                          {roleHasPermission(role, permission) ? (
                            <Check className="w-4 h-4 mx-auto text-success" />
                          ) : (
                            <X className="w-4 h-4 mx-auto text-muted-foreground" />
                          )}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {locale === "ar" ? "إغلاق" : "Close"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
