import { uaeToday } from "@shared/uae-date";
import { T } from "@/components/layout/T";
import {
  FormActions,
  FormErrorSummary,
  FormGrid,
  FormSection,
  formSpanFull,
} from "@/components/ui/form-layout";
import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@/lib/zod-resolver";
import { z } from "zod";
import {
  Package,
  Plus,
  Edit,
  Trash2,
  PackagePlus,
  AlertTriangle,
  ArrowDownUp,
  ChevronDown,
  Search,
  Settings2,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DatePicker } from "@/components/ui/date-picker";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { DataTableCard } from "@/components/ui/data-table";
import { ListQueryTable } from "@/components/ui/list-query-table";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { StaleDataNotice } from "@/components/ui/stale-data-notice";
import { Money, MoneyCell } from "@/components/ui/money";
import { RowActions, RowActionButton } from "@/components/ui/row-actions";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { ScrollTabs } from "@/components/ui/scroll-tabs";
import { Disclosure } from "@/components/ui/disclosure";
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { StatusBadge as ToneBadge } from "@/components/ui/status-badge";
import { postablePaymentAccounts } from "@/lib/payment-accounts";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  FormDescription,
} from "@/components/ui/form";
import { Textarea } from "@/components/ui/textarea";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useToast } from "@/hooks/use-toast";
import { useSubmitGate } from "@/hooks/use-submit-gate";
import { useUnconfirmedSave } from "@/hooks/use-unconfirmed-save";
import { UnconfirmedSaveNotice } from "@/components/UnconfirmedSaveNotice";
import { clearUnconfirmedSave, isNoAnswerError, markUnconfirmedSave } from "@/lib/submit-guard";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { apiRequest, queryClient, refreshAfterWrite } from "@/lib/queryClient";
import { formatCurrency, formatDate } from "@/lib/format";
import { formatMovementQuantity } from "@/lib/inventoryMovement";
import type { Product, InventoryMovement } from "@shared/schema";
import { isValidGtin, RCM_GOODS_TYPES } from "@shared/vat-classification";

// ─── Schemas ──────────────────────────────────────────────

const productFormSchema = z.object({
  name: z.string().min(1, "forms.errors.productNameRequired"),
  nameAr: z.string().optional().nullable(),
  sku: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  unitPrice: z.coerce.number().min(0, "forms.errors.unitPriceNonNegative"),
  costPrice: z.coerce.number().min(0, "forms.errors.costPriceNonNegative").optional().nullable(),
  vatRate: z.coerce.number().min(0).max(1, "forms.errors.vatRateRange"),
  unit: z.string().min(1, "forms.errors.unitRequired"),
  lowStockThreshold: z.coerce.number().int().min(0).optional().nullable(),
  productType: z.enum(["inventory", "service", "bundle"]).optional(),
  reorderPoint: z
    .preprocess(
      (v) => (v === "" || v === undefined ? null : v),
      z.coerce.number().int().min(0).nullable()
    )
    .optional(),
  // S1 (W4-C): e-invoicing identity for domestic reverse-charge goods (PINT AE).
  gtin: z
    .string()
    .trim()
    .optional()
    .nullable()
    .refine(
      (v) => !v || isValidGtin(v),
      "GTIN must be 8, 12, 13 or 14 digits with a valid check digit"
    ),
  rcmGoodsType: z.string().optional().nullable(),
});

type ProductFormData = z.infer<typeof productFormSchema>;

/** "none" in the goods-type picker means "not a reverse-charge good"; "" GTIN clears it. */
function productPayload<T extends Partial<ProductFormData>>(data: T): T {
  if (data.rcmGoodsType === undefined && data.gtin === undefined) return data;
  return {
    ...data,
    gtin: data.gtin ? data.gtin : null,
    rcmGoodsType: data.rcmGoodsType && data.rcmGoodsType !== "none" ? data.rcmGoodsType : null,
  };
}

const movementFormSchema = z
  .object({
    type: z.enum(["purchase", "sale", "adjustment", "return"]),
    // Adjustments are signed (stock-take correction); every other type is a positive quantity.
    quantity: z.coerce
      .number()
      .int()
      .refine((n) => n !== 0, "forms.errors.quantityNotZero"),
    unitCost: z.coerce.number().min(0).optional().nullable(),
    date: z.string().optional().nullable(),
    notes: z.string().optional().nullable(),
    // D1 (N7): a manual purchase names the account it was paid from (no GRNI default).
    counterAccountId: z.string().optional().nullable(),
  })
  .refine((v) => v.type === "adjustment" || v.quantity > 0, {
    message: "forms.errors.quantityPositive",
    path: ["quantity"],
  })
  .refine((v) => v.type !== "purchase" || !!v.counterAccountId, {
    message: "forms.errors.paidFromRequired",
    path: ["counterAccountId"],
  });

type MovementFormData = z.infer<typeof movementFormSchema>;

// ─── Component ────────────────────────────────────────────

export default function Inventory() {
  // Spec 3.7: costing settings live behind ⋯ → Costing method, not in a sixth tab.
  const [costingOpen, setCostingOpen] = useState(false);
  const { t, locale } = useTranslation();
  // E2 (J4-r2): a viewer is not offered writes the server refuses (403).
  const { gate, can } = useCompanyPermission();
  const c = INVENTORY_COPY[locale === "ar" ? "ar" : "en"];
  const { toast } = useToast();
  const { companyId, isLoading: isLoadingCompany } = useDefaultCompany();

  const [productDialogOpen, setProductDialogOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [addStockDialogOpen, setAddStockDialogOpen] = useState(false);
  const [stockProduct, setStockProduct] = useState<Product | null>(null);
  const [activeTab, setActiveTab] = useState("products");
  const [searchQuery, setSearchQuery] = useState("");
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [productToDelete, setProductToDelete] = useState<string | null>(null);

  // ─── Queries ──────────────────────────────────────────

  const {
    data: productsData,
    fetchStatus: productsFetchStatus,
    isLoadingError: isProductsLoadError,
    refetch: refetchProducts,
  } = useQuery<Product[]>({
    queryKey: [`/api/companies/${companyId}/products`],
    enabled: !!companyId,
  });
  const productsList = productsData ?? [];
  // Paused before the first response (offline or otherwise): nothing is known about the catalogue yet.
  const isWaitingForProducts = productsData === undefined && productsFetchStatus === "paused";

  const movementsQ = useQuery<InventoryMovement[]>({
    queryKey: [`/api/companies/${companyId}/inventory-movements`],
    enabled: !!companyId && activeTab === "movements",
  });
  const movementsList = movementsQ.data ?? [];

  const { data: ledgerAccounts = [], isLoading: isLoadingAccounts } = useQuery<
    Array<{ id: string; code: string; nameEn: string; nameAr?: string | null; type: string }>
  >({
    queryKey: ["/api/companies", companyId, "accounts"],
    enabled: !!companyId && addStockDialogOpen,
  });
  const paymentAccounts = postablePaymentAccounts(ledgerAccounts);

  // ─── Forms ────────────────────────────────────────────

  const productForm = useForm<ProductFormData>({
    resolver: zodResolver(productFormSchema),
    defaultValues: {
      name: "",
      nameAr: "",
      sku: "",
      description: "",
      unitPrice: 0,
      costPrice: 0,
      vatRate: 0.05,
      unit: "pcs",
      lowStockThreshold: 10,
    },
  });

  const editingProductType = (editingProduct as (Product & { productType?: string }) | null)
    ?.productType;
  const isServiceType = (productForm.watch("productType") ?? editingProductType) === "service";
  const einvoiceOpenByDefault =
    !!editingProduct?.gtin ||
    (!!editingProduct?.rcmGoodsType && editingProduct.rcmGoodsType !== "none");

  const movementForm = useForm<MovementFormData>({
    resolver: zodResolver(movementFormSchema),
    defaultValues: {
      type: "purchase",
      quantity: 1,
      unitCost: 0,
      notes: "",
    },
  });

  // ─── Mutations ────────────────────────────────────────

  const createProductMutation = useMutation({
    mutationFn: (data: ProductFormData) =>
      apiRequest("POST", `/api/companies/${companyId}/products`, productPayload(data)),
    onSuccess: () => {
      refreshAfterWrite([`/api/companies/${companyId}/products`]);
      toast({
        title: translateNow("toasts.productCreated"),
        description: translateNow("toasts.theProductHasBeenAddedSuccessfully"),
      });
      setProductDialogOpen(false);
      productForm.reset();
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const updateProductMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<ProductFormData> }) =>
      apiRequest("PATCH", `/api/products/${id}`, productPayload(data)),
    onSuccess: () => {
      refreshAfterWrite([`/api/companies/${companyId}/products`]);
      toast({
        title: translateNow("toasts.productUpdated"),
        description: translateNow("toasts.theProductHasBeenUpdatedSuccessfully"),
      });
      setProductDialogOpen(false);
      setEditingProduct(null);
      productForm.reset();
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const deleteProductMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/products/${id}`),
    onSuccess: () => {
      refreshAfterWrite([`/api/companies/${companyId}/products`]);
      toast({
        title: translateNow("toasts.productDeleted"),
        description: translateNow("toasts.theProductHasBeenDeleted"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const submitGate = useSubmitGate();
  const movementUnconfirmed = useUnconfirmedSave(
    addStockDialogOpen && stockProduct ? `stock-movement:${stockProduct.id}` : ""
  );

  const addMovementMutation = useMutation({
    networkMode: "always",
    mutationFn: ({ productId, data }: { productId: string; data: MovementFormData }) =>
      apiRequest("POST", `/api/products/${productId}/movements`, {
        type: data.type,
        quantity: data.quantity,
        unitCost: data.unitCost || null,
        date: data.date || undefined,
        notes: data.notes || null,
        ...(data.type === "purchase" ? { counterAccountId: data.counterAccountId } : {}),
      }),
    onSuccess: (res: { warnings?: string[] }, { productId }) => {
      clearUnconfirmedSave(`stock-movement:${productId}`);
      if (stockProduct?.id === productId) movementUnconfirmed.settled();
      refreshAfterWrite([`/api/companies/${companyId}/products`]);
      queryClient.invalidateQueries({
        queryKey: [`/api/companies/${companyId}/inventory-movements`],
      });
      queryClient.invalidateQueries({
        queryKey: [`/api/companies/${companyId}/inventory/valuation`],
      });
      toast({
        title: c.stockUpdated,
        description: res?.warnings?.includes("NEGATIVE_STOCK")
          ? c.negativeWarning
          : c.postedToLedger,
      });
      setAddStockDialogOpen(false);
      setStockProduct(null);
      movementForm.reset();
    },
    onError: (error: Error, { productId }) => {
      if (isNoAnswerError(error)) {
        markUnconfirmedSave(`stock-movement:${productId}`);
        if (stockProduct?.id === productId) movementUnconfirmed.markNoAnswer();
        refreshAfterWrite([`/api/companies/${companyId}/products`]);
        queryClient.invalidateQueries({
          queryKey: [`/api/companies/${companyId}/inventory-movements`],
        });
        queryClient.invalidateQueries({
          queryKey: [`/api/companies/${companyId}/inventory/valuation`],
        });
        return;
      }
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  // ─── Handlers ─────────────────────────────────────────

  const handleOpenCreateDialog = () => {
    setEditingProduct(null);
    productForm.reset({
      name: "",
      nameAr: "",
      sku: "",
      description: "",
      unitPrice: 0,
      costPrice: 0,
      vatRate: 0.05,
      unit: "pcs",
      lowStockThreshold: 10,
    });
    setProductDialogOpen(true);
  };

  const handleOpenEditDialog = (product: Product) => {
    setEditingProduct(product);
    productForm.reset({
      name: product.name,
      nameAr: product.nameAr || "",
      sku: product.sku || "",
      description: product.description || "",
      unitPrice: product.unitPrice,
      costPrice: product.costPrice || 0,
      vatRate: product.vatRate,
      unit: product.unit,
      lowStockThreshold: product.lowStockThreshold || 10,
      gtin: product.gtin || "",
      rcmGoodsType: product.rcmGoodsType || "none",
    });
    setProductDialogOpen(true);
  };

  const handleOpenAddStockDialog = (product: Product) => {
    setStockProduct(product);
    movementForm.reset({
      type: "purchase",
      quantity: 1,
      unitCost: product.costPrice || 0,
      notes: "",
    });
    setAddStockDialogOpen(true);
  };

  const handleProductSubmit = (data: ProductFormData) => {
    if (editingProduct) {
      updateProductMutation.mutate({ id: editingProduct.id, data });
    } else {
      createProductMutation.mutate(data);
    }
  };

  const handleMovementSubmit = (data: MovementFormData) => {
    if (!movementUnconfirmed.canSubmit || !submitGate.begin()) return;
    if (!stockProduct) {
      submitGate.end();
      return;
    }
    movementUnconfirmed.setConfirmed(false);
    addMovementMutation.mutate(
      { productId: stockProduct.id, data },
      { onSettled: () => submitGate.end() }
    );
  };

  // ─── Helpers ──────────────────────────────────────────

  const getMovementTypeBadge = (type: string) => {
    switch (type) {
      case "purchase":
        return (
          <Badge variant="outline">
            <T k="pages.purchase" />
          </Badge>
        );
      case "sale":
        return <Badge variant="outline">{t["screens.sale"]}</Badge>;
      case "adjustment":
        return (
          <Badge variant="outline">
            <T k="pages.adjustment" />
          </Badge>
        );
      case "return":
        return (
          <Badge variant="outline">
            <T k="pages.return" />
          </Badge>
        );
      case "opening":
        return <Badge variant="outline">{t["pages.movementOpening"]}</Badge>;
      default:
        // G8: never print a raw enum; unknown codes are humanised ("stock_take" -> "Stock take").
        return <Badge variant="outline">{humaniseCode(type)}</Badge>;
    }
  };
  // G8: unit codes ("each", "pcs") print through the catalog; free-text units stay as entered.
  const unitLabel = (unit: string | null | undefined) =>
    unit ? (t[`pages.unitShort.${unit.toLowerCase()}`] ?? unit) : "";

  const getProductName = (productId: string): string => {
    const product = productsList.find((p) => p.id === productId);
    return (
      (locale === "ar" && product?.nameAr ? product.nameAr : product?.name) ||
      t["screens.unknownProduct"]
    );
  };

  const lowStockCount = productsList.filter(isLowStockProduct).length;

  const filteredProducts = productsList.filter((product) => {
    if (lowStockOnly && !isLowStockProduct(product)) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      product.name.toLowerCase().includes(q) ||
      (product.sku && product.sku.toLowerCase().includes(q)) ||
      (product.nameAr && product.nameAr.includes(q))
    );
  });

  // ─── Loading State ────────────────────────────────────

  if (isLoadingCompany) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-muted-foreground">{t.loading || "Loading..."}</div>
      </div>
    );
  }

  if (!companyId) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-muted-foreground">
          <T k="pages.pleaseCreateACompanyFirst" />
        </div>
      </div>
    );
  }

  // ─── Render ───────────────────────────────────────────

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={c.inventory}
        title={c.inventory}
        description={t["pageLabels.manageYourProductsAndTrackInventoryMovements"]}
        primaryAction={
          <Button
            onClick={handleOpenCreateDialog}
            data-testid="button-add-product"
            {...gate("documents.write")}
          >
            <Plus aria-hidden />
            <T k="pageLabels.addProduct" />
          </Button>
        }
        overflow={
          <DropdownMenuItem onSelect={() => setCostingOpen(true)} data-testid="menu-costing-method">
            <Settings2 aria-hidden />
            {c.costingMethod}
          </DropdownMenuItem>
        }
      />

      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <div className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
          <ScrollTabs
            maxVisible={4}
            value={activeTab}
            onValueChange={setActiveTab}
            aria-label={c.inventory}
          >
            <TabsTrigger value="products">
              <Package aria-hidden />
              <T k="pages.products" />
            </TabsTrigger>
            <TabsTrigger value="movements">
              <ArrowDownUp aria-hidden />
              {c.movements}
            </TabsTrigger>
            <TabsTrigger value="valuation">{c.valuation}</TabsTrigger>
            <TabsTrigger value="warehouses" data-testid="tab-warehouses">
              {c.warehouses}
            </TabsTrigger>
            <TabsTrigger value="stocktake" data-testid="tab-stocktake">
              {c.stocktake}
            </TabsTrigger>
          </ScrollTabs>
        </div>

        <InventoryAccountingTabs
          companyId={companyId}
          activeTab={activeTab}
          products={productsList}
          c={c}
          locale={locale}
          costingOpen={costingOpen}
          onCostingOpenChange={setCostingOpen}
        />

        {/* ─── Products Tab ──────────────────────────────── */}
        <TabsContent value="products" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <div className="relative w-full sm:w-72">
                <Search
                  className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  placeholder={t["screens.searchProducts"]}
                  aria-label={t["screens.searchProducts"]}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-9 ps-9"
                />
              </div>
              <Button
                type="button"
                variant={lowStockOnly ? "default" : "outline"}
                size="sm"
                aria-pressed={lowStockOnly}
                data-testid="filter-low-stock"
                onClick={() => setLowStockOnly((prev) => !prev)}
                className="rounded-full"
              >
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                {t["screens.lowStock"]}
                {productsData !== undefined && (
                  <span
                    className={cn(
                      "ms-0.5 rounded-full px-1.5 text-xs tabular-nums",
                      lowStockOnly
                        ? "border border-primary-foreground/30 text-primary-foreground"
                        : "bg-muted text-muted-foreground"
                    )}
                  >
                    {lowStockCount}
                  </span>
                )}
              </Button>
            </div>
            {productsData !== undefined && (
              <p className="text-small text-muted-foreground">
                {formatMessage(t["pages.inventoryProductCount"], { count: productsData.length })}
              </p>
            )}
          </div>
          <DataTableCard
            // A failed refresh keeps the cached answer; only a failed first load blocks the card.
            status={
              isProductsLoadError
                ? "error"
                : isWaitingForProducts
                  ? "ready"
                  : productsData === undefined
                    ? "loading"
                    : filteredProducts.length === 0
                      ? "empty"
                      : "ready"
            }
            error={{
              testId: "inventory-products-error",
              title: t["pages.inventoryLoadError"],
              onRetry: () => void refetchProducts(),
            }}
            columnLabels={[t["screens.product"], t["reportCenter.stock"], t.status]}
            empty={{
              icon: Package,
              title:
                searchQuery.trim() || lowStockOnly
                  ? t["pages.inventoryNoMatch"]
                  : t["pages.inventoryEmpty"],
              action: lowStockOnly
                ? {
                    label: t["pages.clearFilter"],
                    onClick: () => {
                      setLowStockOnly(false);
                      setSearchQuery("");
                    },
                  }
                : searchQuery.trim() || !can("documents.write")
                  ? undefined
                  : { label: t["pageLabels.addProduct"], onClick: handleOpenCreateDialog },
            }}
          >
            {isWaitingForProducts ? (
              <p
                role="status"
                data-testid="inventory-products-waiting"
                className="px-4 py-8 text-center text-small text-muted-foreground"
              >
                {t["pages.inventoryWaiting"]}
              </p>
            ) : (
              <Table className="row-cards">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-full">{t["screens.product"]}</TableHead>
                    <TableHead>{t["screens.sku"]}</TableHead>
                    <TableHead data-numeric="">
                      <T k="pages.unitPrice" />
                    </TableHead>
                    <TableHead data-numeric="">
                      <T k="pages.costPrice" />
                    </TableHead>
                    <TableHead data-numeric="">
                      <T k="reportCenter.stock" />
                    </TableHead>
                    <TableHead>
                      <T k="pages.status" />
                    </TableHead>
                    <TableHead>
                      <span className="sr-only">{t.actions || "Actions"}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredProducts.map((product) => {
                    const isLowStock = isLowStockProduct(product);
                    return (
                      <TableRow key={product.id}>
                        <TableCell data-truncate="" data-cell="title">
                          <span dir="auto" className="font-medium">
                            {locale === "ar" && product.nameAr ? product.nameAr : product.name}
                          </span>
                          {product.nameAr && locale !== "ar" && (
                            <span dir="rtl" className="ms-2 text-caption text-muted-foreground">
                              {product.nameAr}
                            </span>
                          )}
                        </TableCell>
                        <TableCell
                          data-nowrap=""
                          data-cell="meta"
                          className="text-muted-foreground"
                        >
                          <span dir="ltr" className="[unicode-bidi:isolate]">
                            {product.sku || "—"}
                          </span>
                        </TableCell>
                        <MoneyCell amount={product.unitPrice} className="text-muted-foreground" />
                        <MoneyCell
                          amount={product.costPrice || 0}
                          className="text-muted-foreground"
                        />
                        <TableCell data-numeric="" data-cell="amount">
                          <span className={cn("font-medium", isLowStock && "text-warning")}>
                            {product.currentStock}
                          </span>{" "}
                          <span className="text-caption text-muted-foreground">
                            {unitLabel(product.unit)}
                          </span>
                        </TableCell>
                        <TableCell data-nowrap="" data-cell="status">
                          {isLowStock ? (
                            <Badge variant="warning" dot>
                              <AlertTriangle className="h-3 w-3" aria-hidden />
                              {t["screens.lowStock"]}
                            </Badge>
                          ) : (
                            <StatusBadge status={product.isActive ? "active" : "inactive"} />
                          )}
                        </TableCell>
                        <TableCell data-cell="actions">
                          <RowActions
                            maxInline={1}
                            collapseOnMobile
                            menu={
                              <DropdownMenuItem
                                className="text-destructive focus:text-destructive"
                                onSelect={() => setProductToDelete(product.id)}
                                disabled={!can("documents.write")}
                              >
                                <Trash2 aria-hidden />
                                {t.delete}
                              </DropdownMenuItem>
                            }
                          >
                            <RowActionButton
                              label={t["screens.addStock"]}
                              icon={PackagePlus}
                              onClick={() => handleOpenAddStockDialog(product)}
                              {...gate("documents.write")}
                            />
                            <RowActionButton
                              label={t.edit}
                              icon={Edit}
                              onClick={() => handleOpenEditDialog(product)}
                              {...gate("documents.write")}
                            />
                          </RowActions>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </DataTableCard>
        </TabsContent>

        {/* ─── Movements Tab ─────────────────────────────── */}
        <TabsContent value="movements" className="space-y-3">
          <div>
            <h2 className="text-h2 text-foreground">
              <T k="pageLabels.inventoryMovements" />
            </h2>
            <p className="mt-1 text-small text-muted-foreground">
              <T k="pageLabels.historyOfAllInventoryChangesAcrossProducts" />
            </p>
          </div>
          <ListQueryTable
            query={movementsQ}
            rowCount={movementsList.length}
            loadErrorTestId="movements-error"
            empty={{
              icon: ArrowDownUp,
              title: t["screens.noMovements"],
              description: t["screens.noMovementsBody"],
            }}
          >
            <Table className="row-cards">
              <TableHeader>
                <TableRow>
                  <TableHead>{t.date || "Date"}</TableHead>
                  <TableHead className="w-full">
                    <T k="pages.product" />
                  </TableHead>
                  <TableHead>{t.type || "Type"}</TableHead>
                  <TableHead data-numeric="">{t.quantity || "Quantity"}</TableHead>
                  <TableHead data-numeric="">
                    <T k="pages.unitCost" />
                  </TableHead>
                  <TableHead>{t.reference || "Reference"}</TableHead>
                  <TableHead>
                    <T k="pages.notes" />
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {movementsList.map((movement) => (
                  <TableRow key={movement.id}>
                    <TableCell data-nowrap="" data-cell="meta" className="text-muted-foreground">
                      {movement.createdAt ? formatDate(movement.createdAt, locale) : "—"}
                    </TableCell>
                    <TableCell
                      data-truncate=""
                      data-cell="title"
                      dir="auto"
                      className="font-medium"
                    >
                      {getProductName(movement.productId)}
                    </TableCell>
                    <TableCell data-nowrap="" data-cell="status">
                      {getMovementTypeBadge(movement.type)}
                    </TableCell>
                    <TableCell data-numeric="" data-cell="amount" className="font-medium">
                      <span dir="ltr">
                        {formatMovementQuantity(movement.type, movement.quantity)}
                      </span>
                    </TableCell>
                    {movement.unitCost != null ? (
                      <MoneyCell amount={movement.unitCost} className="text-muted-foreground" />
                    ) : (
                      <TableCell data-numeric="" className="text-muted-foreground">
                        —
                      </TableCell>
                    )}
                    <TableCell data-nowrap="" data-cell="meta" className="text-muted-foreground">
                      <span dir="ltr" className="[unicode-bidi:isolate]">
                        {movement.reference || "—"}
                      </span>
                    </TableCell>
                    <TableCell data-truncate="" className="text-muted-foreground">
                      {movement.notes || "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ListQueryTable>
        </TabsContent>
      </Tabs>

      {/* ─── Product Create/Edit Dialog ──────────────────── */}
      <Dialog open={productDialogOpen} onOpenChange={setProductDialogOpen}>
        <DialogContent size="lg" data-testid="dialog-product-form">
          <DialogHeader>
            <DialogTitle>
              {editingProduct ? t["screens.editProduct"] : t["pageLabels.addProduct"]}
            </DialogTitle>
            <DialogDescription>
              {editingProduct ? t["forms.product.editDesc"] : t["forms.product.newDesc"]}
            </DialogDescription>
          </DialogHeader>

          <Form {...productForm}>
            <form
              onSubmit={productForm.handleSubmit(handleProductSubmit)}
              noValidate
              className="space-y-6"
            >
              <FormErrorSummary />
              <FormSection title={t["forms.section.item"]}>
                <FormGrid>
                  <FormField
                    control={productForm.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel required>{t["screens.invName"]}</FormLabel>
                        <FormControl>
                          <Input dir="auto" placeholder={t["screens.inv2ProductName"]} {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="nameAr"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t["screens.inv2NameArabic"]}</FormLabel>
                        <FormControl>
                          <Input
                            placeholder="اسم المنتج"
                            dir="rtl"
                            {...field}
                            value={field.value || ""}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="sku"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t["screens.invSku"]}</FormLabel>
                        <FormControl>
                          <Input ltr placeholder="PROD-001" {...field} value={field.value || ""} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="unit"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel required>{t["screens.invUnit"]}</FormLabel>
                        <Select onValueChange={field.onChange} value={field.value}>
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder={t["screens.inv2SelectUnit"]} />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="pcs">{t["forms.product.unit.pcs"]}</SelectItem>
                            <SelectItem value="kg">{t["forms.product.unit.kg"]}</SelectItem>
                            <SelectItem value="m">{t["forms.product.unit.m"]}</SelectItem>
                            <SelectItem value="hr">{t["forms.product.unit.hr"]}</SelectItem>
                            <SelectItem value="box">{t["forms.product.unit.box"]}</SelectItem>
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="productType"
                    render={({ field }) => {
                      const selectedProductType = field.value ?? editingProductType ?? "inventory";
                      return (
                        <FormItem>
                          <FormLabel>{c.productType}</FormLabel>
                          <Select
                            onValueChange={(v) => {
                              if (v) field.onChange(v);
                            }}
                            value={selectedProductType}
                          >
                            <FormControl>
                              <SelectTrigger>
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="inventory">{c.typeInventory}</SelectItem>
                              <SelectItem value="service">{c.typeService}</SelectItem>
                              {editingProductType === "bundle" && (
                                <SelectItem value="bundle">{c.typeBundle}</SelectItem>
                              )}
                            </SelectContent>
                          </Select>
                          {selectedProductType === "bundle" && (
                            <FormDescription>{c.bundleStockNote}</FormDescription>
                          )}
                          <FormMessage />
                        </FormItem>
                      );
                    }}
                  />
                  <div className="hidden sm:block" aria-hidden />
                  <FormField
                    control={productForm.control}
                    name="description"
                    render={({ field }) => (
                      <FormItem className={formSpanFull}>
                        <FormLabel>{t.description}</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder={t["screens.inv2ProductDescriptionOptional"]}
                            {...field}
                            value={field.value || ""}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </FormGrid>
              </FormSection>
              <FormSection title={t["forms.section.pricing"]}>
                <FormGrid>
                  <FormField
                    control={productForm.control}
                    name="unitPrice"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel required>{t.unitPrice}</FormLabel>
                        <FormControl>
                          <Input type="number" step="0.01" min="0" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="costPrice"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          <T k="pages.costPrice" />
                        </FormLabel>
                        <FormControl>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            {...field}
                            value={field.value ?? 0}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="vatRate"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          <T k="pages.vatRate" />
                        </FormLabel>
                        <Select
                          onValueChange={(v) => field.onChange(parseFloat(v))}
                          value={String(field.value)}
                        >
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder={t["screens.inv2SelectVatRate"]} />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="0">{t["forms.product.vat0"]}</SelectItem>
                            <SelectItem value="0.05">{t["forms.product.vat5"]}</SelectItem>
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  {!isServiceType && <div className="hidden sm:block" aria-hidden />}
                  {!isServiceType && (
                    <FormField
                      control={productForm.control}
                      name="reorderPoint"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{c.reorderPoint}</FormLabel>
                          <FormControl>
                            <Input
                              type="number"
                              min="0"
                              step="1"
                              {...field}
                              value={field.value ?? ""}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  )}
                  {!isServiceType && (
                    <FormField
                      control={productForm.control}
                      name="lowStockThreshold"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            <T k="pageLabels.lowStockThreshold" />
                          </FormLabel>
                          <FormControl>
                            <Input
                              type="number"
                              min="0"
                              step="1"
                              {...field}
                              value={field.value ?? 10}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  )}
                </FormGrid>
              </FormSection>
              <Disclosure
                key={editingProduct?.id ?? "new"}
                title={t["forms.product.einvoiceTitle"]}
                defaultOpen={einvoiceOpenByDefault}
                data-testid="disclosure-product-einvoice"
              >
                <p className="mb-3 text-sm text-muted-foreground">
                  {t["forms.product.einvoiceDesc"]}
                </p>
                <FormGrid>
                  <FormField
                    control={productForm.control}
                    name="gtin"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          <T k="pages.productGtin" />
                        </FormLabel>
                        <FormControl>
                          <Input
                            ltr
                            inputMode="numeric"
                            {...field}
                            value={field.value ?? ""}
                            data-testid="input-product-gtin"
                          />
                        </FormControl>
                        <FormDescription>{t["forms.product.gtinHelp"]}</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={productForm.control}
                    name="rcmGoodsType"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          <T k="pages.productRcmGoodsType" />
                        </FormLabel>
                        <Select onValueChange={field.onChange} value={field.value || "none"}>
                          <FormControl>
                            <SelectTrigger data-testid="select-product-rcm-goods-type">
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="none">{t["pages.productRcmNone"]}</SelectItem>
                            {RCM_GOODS_TYPES.map((code) => (
                              <SelectItem key={code} value={code}>
                                {code}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </FormGrid>
              </Disclosure>

              <FormActions sticky>
                <Button type="button" variant="outline" onClick={() => setProductDialogOpen(false)}>
                  {t.cancel}
                </Button>
                <Button
                  type="submit"
                  className="sm:min-w-32"
                  disabled={createProductMutation.isPending || updateProductMutation.isPending}
                >
                  {createProductMutation.isPending || updateProductMutation.isPending
                    ? t["forms.saving"]
                    : editingProduct
                      ? t.save
                      : t["pageLabels.addProduct"]}
                </Button>
              </FormActions>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      {/* ─── Add Stock Dialog ────────────────────────────── */}
      <Dialog open={addStockDialogOpen} onOpenChange={setAddStockDialogOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>
              <T k="pageLabels.addStock" />
            </DialogTitle>
            <DialogDescription>
              {stockProduct
                ? `Record inventory movement for "${stockProduct.name}"`
                : t["inventory.recordInventoryMovement"]}
            </DialogDescription>
          </DialogHeader>

          <Form {...movementForm}>
            <form onSubmit={movementForm.handleSubmit(handleMovementSubmit)} className="space-y-4">
              <FormField
                control={movementForm.control}
                name="type"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t.type || "Type"} *</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder={t["screens.inv2SelectType"]} />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="purchase">
                          <T k="pages.purchase" />
                        </SelectItem>
                        <SelectItem value="sale">{c.saleIssue}</SelectItem>
                        <SelectItem value="adjustment">
                          <T k="pages.adjustment" />
                        </SelectItem>
                        <SelectItem value="return">
                          <T k="pages.return" />
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {movementForm.watch("type") === "purchase" && (
                <FormField
                  control={movementForm.control}
                  name="counterAccountId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        <T k="inventory.paidFrom" /> *
                      </FormLabel>
                      {isLoadingAccounts ? (
                        <div
                          className="h-9 w-full animate-pulse rounded-md bg-muted"
                          aria-busy="true"
                          data-testid="movement-accounts-loading"
                        />
                      ) : (
                        <Select onValueChange={field.onChange} value={field.value ?? ""}>
                          <FormControl>
                            <SelectTrigger data-testid="select-movement-paid-from">
                              <SelectValue placeholder={t["inventory.paidFrom"]} />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {paymentAccounts.map((a) => (
                              <SelectItem key={a.id} value={a.id}>
                                {a.code} {locale === "ar" && a.nameAr ? a.nameAr : a.nameEn}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      <p className="text-xs text-muted-foreground">
                        <T k="inventory.paidFromHelp" />
                      </p>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              <FormField
                control={movementForm.control}
                name="quantity"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t.quantity || "Quantity"} *</FormLabel>
                    <FormControl>
                      <Input type="number" step="1" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={movementForm.control}
                name="unitCost"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      <T k="pages.unitCost" />
                    </FormLabel>
                    <FormControl>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        {...field}
                        value={field.value ?? ""}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={movementForm.control}
                name="notes"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      <T k="pages.notes" />
                    </FormLabel>
                    <FormControl>
                      <Textarea
                        placeholder={t["screens.inv2OptionalNotes"]}
                        {...field}
                        value={field.value || ""}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {movementUnconfirmed.unconfirmed && (
                <UnconfirmedSaveNotice
                  noun="stockMovements"
                  confirmed={movementUnconfirmed.confirmed}
                  onConfirmedChange={movementUnconfirmed.setConfirmed}
                />
              )}

              <div className="flex justify-end gap-2 pt-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAddStockDialogOpen(false)}
                >
                  {t.cancel || "Cancel"}
                </Button>
                <Button
                  type="submit"
                  disabled={addMovementMutation.isPending || !movementUnconfirmed.canSubmit}
                >
                  {addMovementMutation.isPending
                    ? t.loading || "Loading..."
                    : t["inventory.recordMovement"]}
                </Button>
              </div>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={!!productToDelete}
        onOpenChange={(open) => {
          if (!open) setProductToDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T k="pageLabels.deleteProduct" />
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t["inventory.thisWillPermanentlyDeleteThis"]}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <T k="pages.cancel" />
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (productToDelete) {
                  deleteProductMutation.mutate(productToDelete);
                  setProductToDelete(null);
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              <T k="pages.delete" />
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function isLowStockProduct(product: Product): boolean {
  return (
    (product as Product & { productType?: string }).productType !== "service" &&
    product.currentStock < (product.lowStockThreshold || 0)
  );
}

function humaniseCode(code: string): string {
  const spaced = code.replace(/[._-]+/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : code;
}

// ─── W4-B: inventory accounting (valuation vs GL, warehouses, stocktake, settings) ──────────

const INVENTORY_COPY = {
  en: {
    movements: "Movements",
    valuation: "Valuation",
    warehouses: "Warehouses",
    stocktake: "Stocktake",
    settings: "Settings",
    stockUpdated: "Stock updated",
    postedToLedger: "The movement and its journal entry were posted.",
    negativeWarning:
      "Recorded. Stock is now negative: the cost is an estimate until the next receipt.",
    saleIssue: "Issue / sale (no invoice)",
    productType: "Product type",
    typeInventory: "Stock item",
    typeService: "Service (no stock)",
    typeBundle: "Bundle / kit",
    bundleStockNote: "Stock and cost aren't tracked for bundles.",
    reorderPoint: "Reorder point",
    product: "Product",
    quantity: "Quantity",
    unitCost: "Unit cost",
    value: "Value (AED)",
    total: "Total",
    glBalance: "General ledger (inventory accounts)",
    difference: "Difference",
    reconciled: "Reconciled to the ledger",
    notReconciled: "Does not reconcile — investigate",
    ageing: "Stock ageing (days on hand)",
    reorder: "Below reorder point",
    suggested: "Suggested order",
    none: "Nothing to show",
    code: "Code",
    name: "Name",
    nameAr: "Arabic name",
    addWarehouse: "Add warehouse",
    defaultWh: "Default",
    units: "Units",
    transfer: "Transfer stock",
    from: "From",
    to: "To",
    submit: "Submit",
    counted: "Counted",
    countDate: "Count date",
    createCount: "Create count",
    post: "Post",
    posted: "Posted",
    draft: "Draft",
    lines: "Lines",
    costingMethod: "Costing method",
    costingHint: "How the cost of goods sold is measured for every stock item.",
    inventory: "Inventory",
    newCount: "New count",
    cancel: "Cancel",
    valuationDiffers:
      "Stock is valued at {stock}; the inventory accounts hold {ledger}. Difference: {difference}.",
    weightedAverage: "Weighted average",
    fifo: "FIFO (first in, first out)",
    allowNegative: "Allow negative stock (with a warning)",
    save: "Save",
    saved: "Saved",
    error: "Error",
  },
  ar: {
    movements: "الحركات",
    valuation: "التقييم",
    warehouses: "المستودعات",
    stocktake: "الجرد",
    settings: "الإعدادات",
    stockUpdated: "تم تحديث المخزون",
    postedToLedger: "تم ترحيل الحركة وقيدها المحاسبي.",
    negativeWarning: "تم التسجيل. المخزون الآن سالب: التكلفة تقديرية حتى الاستلام التالي.",
    saleIssue: "صرف / بيع (بدون فاتورة)",
    productType: "نوع المنتج",
    typeInventory: "صنف مخزني",
    typeService: "خدمة (بدون مخزون)",
    typeBundle: "حزمة / طقم",
    bundleStockNote: "لا يتم تتبع المخزون ولا التكلفة للحزم.",
    reorderPoint: "حد إعادة الطلب",
    product: "المنتج",
    quantity: "الكمية",
    unitCost: "تكلفة الوحدة",
    value: "القيمة (درهم)",
    total: "الإجمالي",
    glBalance: "دفتر الأستاذ (حسابات المخزون)",
    difference: "الفرق",
    reconciled: "مطابق لدفتر الأستاذ",
    notReconciled: "غير مطابق — يرجى المراجعة",
    ageing: "أعمار المخزون (أيام)",
    reorder: "أقل من حد إعادة الطلب",
    suggested: "الكمية المقترحة",
    none: "لا توجد بيانات",
    code: "الرمز",
    name: "الاسم",
    nameAr: "الاسم بالعربية",
    addWarehouse: "إضافة مستودع",
    defaultWh: "افتراضي",
    units: "الوحدات",
    transfer: "تحويل مخزون",
    from: "من",
    to: "إلى",
    submit: "إرسال",
    counted: "المعدود",
    countDate: "تاريخ الجرد",
    createCount: "إنشاء جرد",
    post: "ترحيل",
    posted: "مرحّل",
    draft: "مسودة",
    lines: "البنود",
    costingMethod: "طريقة التكلفة",
    costingHint: "طريقة قياس تكلفة البضاعة المباعة لكل صنف مخزني.",
    inventory: "المخزون",
    newCount: "جرد جديد",
    cancel: "إلغاء",
    valuationDiffers: "قيمة المخزون {stock}، ورصيد حسابات المخزون {ledger}. الفرق: {difference}.",
    weightedAverage: "المتوسط المرجح",
    fifo: "الوارد أولاً صادر أولاً",
    allowNegative: "السماح بالمخزون السالب (مع تحذير)",
    save: "حفظ",
    saved: "تم الحفظ",
    error: "خطأ",
  },
} as const;

type InventoryCopy = (typeof INVENTORY_COPY)["en"] | (typeof INVENTORY_COPY)["ar"];

interface ValuationReport {
  rows: Array<{
    productId: string;
    name: string;
    nameAr: string | null;
    sku: string | null;
    quantity: number;
    unitCost: string;
    value: string;
  }>;
  totalValue: string;
  glBalance: string;
  difference: string;
  reconciled: boolean;
}
interface AgeingReport {
  totals: Array<{ label: string; qty: number; value: string }>;
}
interface ReorderRow {
  productId: string;
  name: string;
  nameAr: string | null;
  currentStock: number;
  reorderPoint: number;
  suggestedOrderQty: number;
}
interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  name_ar: string | null;
  is_default: boolean;
  totalUnits: number;
}
interface StocktakeRow {
  id: string;
  count_date: string;
  status: string;
  lineCount: number;
}

function InventoryAccountingTabs({
  companyId,
  activeTab,
  products,
  c,
  locale,
  costingOpen,
  onCostingOpenChange,
}: {
  companyId: string;
  activeTab: string;
  products: Product[];
  c: InventoryCopy;
  locale: string;
  costingOpen: boolean;
  onCostingOpenChange: (open: boolean) => void;
}) {
  const [warehouseOpen, setWarehouseOpen] = useState(false);
  const [countOpen, setCountOpen] = useState(false);
  const [ageingOpen, setAgeingOpen] = useState(false);
  const [reorderOpen, setReorderOpen] = useState(false);
  const { toast } = useToast();
  const base = `/api/companies/${companyId}`;
  const valuation = useQuery<ValuationReport>({
    queryKey: [`${base}/inventory/valuation`],
    enabled: activeTab === "valuation",
  });
  const ageing = useQuery<AgeingReport>({
    queryKey: [`${base}/inventory/ageing`],
    enabled: activeTab === "valuation" && ageingOpen,
  });
  const reorder = useQuery<ReorderRow[]>({
    queryKey: [`${base}/inventory/reorder`],
    enabled: activeTab === "valuation",
  });
  const warehousesQ = useQuery<WarehouseRow[]>({
    queryKey: [`${base}/warehouses`],
    enabled: activeTab === "warehouses",
  });
  const stocktakesQ = useQuery<StocktakeRow[]>({
    queryKey: [`${base}/stocktakes`],
    enabled: activeTab === "stocktake",
  });
  const settingsQ = useQuery<{ costingMethod: string; allowNegativeStock: boolean }>({
    queryKey: [`${base}/inventory/settings`],
    enabled: costingOpen,
  });
  const stocked = products.filter(
    (p) => (p as Product & { productType?: string }).productType !== "service"
  );

  const fail = (e: Error) =>
    toast({ title: c.error, description: e?.message, variant: "destructive" });
  const refresh = () => {
    for (const k of [
      "inventory/valuation",
      "inventory/ageing",
      "inventory/reorder",
      "warehouses",
      "stocktakes",
      "inventory-movements",
    ]) {
      queryClient.invalidateQueries({ queryKey: [`${base}/${k}`] });
    }
    refreshAfterWrite([`${base}/products`]);
  };

  const [wh, setWh] = useState({ code: "", name: "", nameAr: "" });
  const addWarehouse = useMutation({
    mutationFn: () =>
      apiRequest("POST", `${base}/warehouses`, {
        code: wh.code,
        name: wh.name,
        nameAr: wh.nameAr || null,
      }),
    onSuccess: () => {
      setWh({ code: "", name: "", nameAr: "" });
      setWarehouseOpen(false);
      refresh();
    },
    onError: fail,
  });
  const [tr, setTr] = useState({
    productId: "",
    fromWarehouseId: "",
    toWarehouseId: "",
    quantity: 1,
  });
  const transfer = useMutation({
    mutationFn: () => apiRequest("POST", `${base}/inventory/transfers`, tr),
    onSuccess: () => {
      toast({ title: c.saved });
      refresh();
    },
    onError: fail,
  });
  const [count, setCount] = useState({
    productId: "",
    countedQty: 0,
    countDate: uaeToday(),
  });
  const createCount = useMutation({
    mutationFn: () =>
      apiRequest("POST", `${base}/stocktakes`, {
        countDate: count.countDate,
        lines: [{ productId: count.productId, countedQty: Number(count.countedQty) }],
      }),
    onSuccess: () => {
      setCountOpen(false);
      refresh();
    },
    onError: fail,
  });
  const postCount = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `${base}/stocktakes/${id}/post`, {}),
    onSuccess: () => {
      toast({ title: c.posted });
      refresh();
    },
    onError: fail,
  });
  const saveSettings = useMutation({
    mutationFn: (body: { costingMethod?: string; allowNegativeStock?: boolean }) =>
      apiRequest("PUT", `${base}/inventory/settings`, body),
    onSuccess: () => {
      toast({ title: c.saved });
      queryClient.invalidateQueries({ queryKey: [`${base}/inventory/settings`] });
    },
    onError: fail,
  });
  const nameOf = (p: { name: string; nameAr?: string | null }) =>
    locale === "ar" && p.nameAr ? p.nameAr : p.name;
  const v = valuation.data;
  const isBlockedLoad = (q: { data: unknown; isLoadingError: boolean; fetchStatus: string }) =>
    q.data === undefined && (q.isLoadingError || q.fetchStatus === "paused");
  const renderLoadError = (
    testId: string,
    // i18n-ignore: TypeScript type, not UI text
    q: { error: unknown; fetchStatus: string; refetch: () => Promise<unknown> }
  ) => (
    <LoadErrorState
      compact
      error={q.fetchStatus === "paused" ? null : q.error}
      onRetry={() => void q.refetch()}
      testId={testId}
    />
  );

  return (
    <>
      <TabsContent value="valuation" className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>{c.valuation}</CardTitle>
            {v?.reconciled && (
              <CardDescription>
                <ToneBadge tone="success" data-ties-state="ties">
                  {c.reconciled}
                </ToneBadge>
              </CardDescription>
            )}
          </CardHeader>
          <CardContent className="space-y-4">
            {isBlockedLoad(valuation) ? (
              renderLoadError("valuation-error", valuation)
            ) : v === undefined ? (
              <div
                className="h-32 w-full animate-pulse rounded-md bg-muted"
                aria-busy="true"
                data-testid="valuation-loading"
              />
            ) : (
              <>
                {!v.reconciled && (
                  <Alert tone="danger" title={c.notReconciled} data-ties-state="differs">
                    {formatMessage(c.valuationDiffers, {
                      stock: formatCurrency(Number(v.totalValue), "AED", locale),
                      ledger: formatCurrency(Number(v.glBalance), "AED", locale),
                      difference: formatCurrency(Number(v.difference), "AED", locale),
                    })}
                  </Alert>
                )}
                {/* Under 640 px the four-column table cannot fit: each product is a two-line row
                    (name over quantity × unit cost, value at the end). */}
                <ul
                  className="divide-y divide-border sm:hidden"
                  data-testid="valuation-list-mobile"
                >
                  {(v.rows ?? []).map((r) => (
                    <li key={r.productId} className="flex items-start justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <p className="text-small font-medium text-foreground">{nameOf(r)}</p>
                        <p className="text-caption text-muted-foreground tabular-nums">
                          <span dir="ltr">{r.quantity}</span> ×{" "}
                          <Money amount={Number(r.unitCost)} />
                        </p>
                      </div>
                      <Money amount={Number(r.value)} className="shrink-0 text-small" />
                    </li>
                  ))}
                  <li className="flex items-center justify-between gap-3 py-3 font-semibold">
                    <span>{c.total}</span>
                    <Money amount={Number(v.totalValue)} className="text-small" />
                  </li>
                  <li className="flex items-center justify-between gap-3 py-3 text-small">
                    <span>{c.glBalance}</span>
                    <Money amount={Number(v.glBalance)} />
                  </li>
                  <li className="flex items-center justify-between gap-3 py-3 text-small">
                    <span>{c.difference}</span>
                    <Money amount={Number(v.difference)} />
                  </li>
                </ul>
                <Table className="hidden sm:table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{c.product}</TableHead>
                      <TableHead data-numeric="">{c.quantity}</TableHead>
                      <TableHead data-numeric="">{c.unitCost}</TableHead>
                      <TableHead data-numeric="">{c.value}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(v.rows ?? []).map((r) => (
                      <TableRow key={r.productId}>
                        <TableCell>{nameOf(r)}</TableCell>
                        <TableCell data-numeric="">{r.quantity}</TableCell>
                        <MoneyCell amount={Number(r.unitCost)} />
                        <MoneyCell amount={Number(r.value)} />
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell className="font-semibold">{c.total}</TableCell>
                      <TableCell />
                      <TableCell />
                      <MoneyCell amount={Number(v.totalValue)} className="font-semibold" />
                    </TableRow>
                    <TableRow>
                      <TableCell>{c.glBalance}</TableCell>
                      <TableCell />
                      <TableCell />
                      <MoneyCell amount={Number(v.glBalance)} />
                    </TableRow>
                    <TableRow>
                      <TableCell>{c.difference}</TableCell>
                      <TableCell />
                      <TableCell />
                      <MoneyCell amount={Number(v.difference)} />
                    </TableRow>
                  </TableBody>
                </Table>
              </>
            )}
          </CardContent>
        </Card>
        <div className="grid items-start gap-4 md:grid-cols-2">
          <Card>
            <CardHeader className="p-0">
              <CardTitle>
                <button
                  type="button"
                  aria-expanded={ageingOpen}
                  aria-controls={ageingOpen ? "inventory-stock-ageing-panel" : undefined}
                  data-testid="toggle-stock-ageing"
                  onClick={() => setAgeingOpen((open) => !open)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl p-card text-start transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <span>{c.ageing}</span>
                  <ChevronDown
                    className={cn(
                      "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                      ageingOpen && "rotate-180"
                    )}
                    aria-hidden
                  />
                </button>
              </CardTitle>
            </CardHeader>
            {ageingOpen && (
              <CardContent id="inventory-stock-ageing-panel">
                {isBlockedLoad(ageing) ? (
                  renderLoadError("ageing-error", ageing)
                ) : ageing.data === undefined ? (
                  <div
                    className="h-20 w-full animate-pulse rounded-md bg-muted"
                    aria-busy="true"
                    data-testid="ageing-loading"
                  />
                ) : (
                  <Table>
                    <TableBody>
                      {(ageing.data.totals ?? []).map((b) => (
                        <TableRow key={b.label}>
                          <TableCell>{b.label}</TableCell>
                          <TableCell data-numeric="">{b.qty}</TableCell>
                          <MoneyCell amount={Number(b.value)} />
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            )}
          </Card>
          <Card>
            <CardHeader className="p-0">
              <CardTitle>
                <button
                  type="button"
                  aria-expanded={reorderOpen}
                  aria-controls={reorderOpen ? "inventory-reorder-panel" : undefined}
                  data-testid="toggle-reorder"
                  onClick={() => setReorderOpen((open) => !open)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl p-card text-start transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4" aria-hidden />
                    {c.reorder}
                    {reorder.data !== undefined ? (
                      <span className="tabular-nums" data-testid="reorder-count">
                        ({reorder.data.length})
                      </span>
                    ) : !isBlockedLoad(reorder) ? (
                      <span
                        className="inline-block h-4 w-7 animate-pulse rounded-md bg-muted"
                        aria-busy="true"
                        data-testid="reorder-loading"
                      />
                    ) : null}
                  </span>
                  <ChevronDown
                    className={cn(
                      "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                      reorderOpen && "rotate-180"
                    )}
                    aria-hidden
                  />
                </button>
              </CardTitle>
            </CardHeader>
            {isBlockedLoad(reorder) ? (
              <CardContent id={reorderOpen ? "inventory-reorder-panel" : undefined}>
                {renderLoadError("reorder-error", reorder)}
              </CardContent>
            ) : reorderOpen ? (
              <CardContent id="inventory-reorder-panel">
                {reorder.data === undefined ? (
                  <div className="h-16 w-full animate-pulse rounded-md bg-muted" aria-busy="true" />
                ) : reorder.data.length === 0 ? (
                  <p className="text-muted-foreground text-sm">{c.none}</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{c.product}</TableHead>
                        <TableHead data-numeric="">{c.quantity}</TableHead>
                        <TableHead data-numeric="">{c.reorderPoint}</TableHead>
                        <TableHead data-numeric="">{c.suggested}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {reorder.data.map((r) => (
                        <TableRow key={r.productId}>
                          <TableCell>{nameOf(r)}</TableCell>
                          <TableCell data-numeric="">{r.currentStock}</TableCell>
                          <TableCell data-numeric="">{r.reorderPoint}</TableCell>
                          <TableCell data-numeric="">{r.suggestedOrderQty}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            ) : null}
          </Card>
        </div>
      </TabsContent>

      <TabsContent value="warehouses" className="space-y-4">
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 space-y-0">
            <CardTitle>{c.warehouses}</CardTitle>
            <Button size="sm" variant="outline" onClick={() => setWarehouseOpen(true)}>
              <Plus aria-hidden />
              {c.addWarehouse}
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            {isBlockedLoad(warehousesQ) ? (
              renderLoadError("warehouses-error", warehousesQ)
            ) : warehousesQ.data === undefined ? (
              <div
                className="h-24 w-full animate-pulse rounded-md bg-muted"
                aria-busy="true"
                data-testid="warehouses-loading"
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{c.code}</TableHead>
                    <TableHead>{c.name}</TableHead>
                    <TableHead data-numeric="">{c.units}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {warehousesQ.data.map((w) => (
                    <TableRow key={w.id}>
                      <TableCell>
                        {w.code} {w.is_default && <Badge variant="secondary">{c.defaultWh}</Badge>}
                      </TableCell>
                      <TableCell>{locale === "ar" && w.name_ar ? w.name_ar : w.name}</TableCell>
                      <TableCell data-numeric="">{w.totalUnits}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{c.transfer}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 md:grid-cols-5">
            <Select value={tr.productId} onValueChange={(productId) => setTr({ ...tr, productId })}>
              <SelectTrigger aria-label={c.product}>
                <SelectValue placeholder={c.product} />
              </SelectTrigger>
              <SelectContent>
                {stocked.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {nameOf(p)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {(["fromWarehouseId", "toWarehouseId"] as const).map((k) => (
              <Select
                key={k}
                value={tr[k]}
                disabled={warehousesQ.data === undefined}
                onValueChange={(id) => setTr({ ...tr, [k]: id })}
              >
                <SelectTrigger aria-label={k === "fromWarehouseId" ? c.from : c.to}>
                  <SelectValue placeholder={k === "fromWarehouseId" ? c.from : c.to} />
                </SelectTrigger>
                <SelectContent>
                  {(warehousesQ.data ?? []).map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.code}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
            <Input
              aria-label={c.quantity}
              type="number"
              min="1"
              value={tr.quantity}
              onChange={(e) => setTr({ ...tr, quantity: Number(e.target.value) })}
            />
            <Button
              disabled={
                warehousesQ.data === undefined ||
                !tr.productId ||
                !tr.fromWarehouseId ||
                !tr.toWarehouseId ||
                transfer.isPending
              }
              onClick={() => transfer.mutate()}
            >
              {c.submit}
            </Button>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="stocktake" className="space-y-4">
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 space-y-0">
            <CardTitle>{c.stocktake}</CardTitle>
            <Button size="sm" variant="outline" onClick={() => setCountOpen(true)}>
              <Plus aria-hidden />
              {c.newCount}
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            {isBlockedLoad(stocktakesQ) ? (
              renderLoadError("stocktake-error", stocktakesQ)
            ) : stocktakesQ.data === undefined ? (
              <div
                className="h-24 w-full animate-pulse rounded-md bg-muted"
                aria-busy="true"
                data-testid="stocktake-loading"
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{c.countDate}</TableHead>
                    <TableHead>{c.lines}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stocktakesQ.data.map((s) => (
                    <TableRow key={s.id}>
                      <TableCell className="tabular-nums">
                        {formatDate(s.count_date, locale)}
                      </TableCell>
                      <TableCell>{s.lineCount}</TableCell>
                      <TableCell className="text-end">
                        {s.status === "draft" ? (
                          <Button
                            size="sm"
                            disabled={postCount.isPending}
                            onClick={() => postCount.mutate(s.id)}
                          >
                            {c.post}
                          </Button>
                        ) : (
                          <Badge variant="secondary">{c.posted}</Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <Dialog open={costingOpen} onOpenChange={onCostingOpenChange}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{c.costingMethod}</DialogTitle>
            <DialogDescription>{c.costingHint}</DialogDescription>
          </DialogHeader>
          {settingsQ.data === undefined ? (
            settingsQ.isLoadingError ? (
              <LoadErrorState
                compact
                error={settingsQ.error}
                onRetry={() => void settingsQ.refetch()}
                testId="costing-settings-error"
              />
            ) : settingsQ.fetchStatus === "paused" ? (
              <LoadErrorState
                compact
                error={null}
                onRetry={() => void settingsQ.refetch()}
                testId="costing-settings-offline"
              />
            ) : (
              <div className="space-y-4" aria-busy="true" data-testid="costing-settings-loading">
                <div className="h-9 w-full animate-pulse rounded-md bg-muted" />
                <div className="h-11 w-full animate-pulse rounded-md bg-muted" />
              </div>
            )
          ) : (
            <div className="space-y-4">
              {settingsQ.isRefetchError && (
                <StaleDataNotice onRetry={() => void settingsQ.refetch()} />
              )}
              <Select
                value={settingsQ.data.costingMethod}
                onValueChange={(costingMethod) => {
                  if (costingMethod) saveSettings.mutate({ costingMethod });
                }}
              >
                <SelectTrigger aria-label={c.costingMethod}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="weighted_average">{c.weightedAverage}</SelectItem>
                  <SelectItem value="fifo">{c.fifo}</SelectItem>
                </SelectContent>
              </Select>
              <label className="flex min-h-11 items-center justify-between gap-3 text-small">
                {c.allowNegative}
                <Switch
                  checked={settingsQ.data.allowNegativeStock}
                  onCheckedChange={(checked) =>
                    saveSettings.mutate({ allowNegativeStock: checked })
                  }
                />
              </label>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={warehouseOpen} onOpenChange={setWarehouseOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{c.addWarehouse}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <Label htmlFor="wh-code">{c.code}</Label>
            <Input
              id="wh-code"
              value={wh.code}
              onChange={(e) => setWh({ ...wh, code: e.target.value })}
            />
            <Label htmlFor="wh-name">{c.name}</Label>
            <Input
              id="wh-name"
              value={wh.name}
              onChange={(e) => setWh({ ...wh, name: e.target.value })}
            />
            <Label htmlFor="wh-name-ar">{c.nameAr}</Label>
            <Input
              id="wh-name-ar"
              dir="rtl"
              value={wh.nameAr}
              onChange={(e) => setWh({ ...wh, nameAr: e.target.value })}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWarehouseOpen(false)}>
              {c.cancel}
            </Button>
            <Button
              disabled={!wh.code || !wh.name || addWarehouse.isPending}
              onClick={() => addWarehouse.mutate()}
            >
              {c.addWarehouse}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={countOpen} onOpenChange={setCountOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{c.newCount}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <Label>{c.product}</Label>
            <Select
              value={count.productId}
              onValueChange={(productId) => setCount({ ...count, productId })}
            >
              <SelectTrigger aria-label={c.product}>
                <SelectValue placeholder={c.product} />
              </SelectTrigger>
              <SelectContent>
                {stocked.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {nameOf(p)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Label htmlFor="count-qty">{c.counted}</Label>
            <Input
              id="count-qty"
              type="number"
              inputMode="decimal"
              min="0"
              value={count.countedQty}
              onChange={(e) => setCount({ ...count, countedQty: Number(e.target.value) })}
            />
            <Label>{c.countDate}</Label>
            <DatePicker
              aria-label={c.countDate}
              value={count.countDate}
              onChange={(value) => setCount({ ...count, countDate: value })}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCountOpen(false)}>
              {c.cancel}
            </Button>
            <Button
              disabled={!count.productId || createCount.isPending}
              onClick={() => createCount.mutate()}
            >
              {c.createCount}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
