import { useMemo, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { productsApi } from "../../api/index.js";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  Select,
  Skeleton,
  TableContainer,
  TableHead,
  Td,
  Th,
  Tr,
} from "../../components/ui/index.js";
import { useDebouncedValue } from "../../hooks/useDebouncedValue.js";
import {
  ADMIN_PRODUCT_STATUSES,
  buildProductPayload,
  validateProductForm,
} from "../../utils/admin.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

const EMPTY_FORM = {
  category_id: "",
  sku: "",
  name: "",
  description: "",
  price: "",
  currency: "INR",
  status: "draft",
};

const PRODUCT_STATUS_TONE = {
  active: "success",
  draft: "warning",
  archived: "neutral",
};

export function AdminProductsPage() {
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const debouncedSearch = useDebouncedValue(searchInput, 250);
  const [page, setPage] = useState(1);

  const [formMode, setFormMode] = useState(null); // null | "create" | "edit"
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [saving, setSaving] = useState(false);

  const [busyProductId, setBusyProductId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [tableNotice, setTableNotice] = useState(null);

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: ({ signal }) => productsApi.listCategories({ signal }),
  });

  const productsQuery = useQuery({
    queryKey: ["admin", "products", { statusFilter, search: debouncedSearch, page }],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      productsApi.listAdminProducts(
        { status: statusFilter, search: debouncedSearch || undefined, page, limit: 15 },
        { signal }
      ),
  });

  const categoryMap = useMemo(() => {
    const m = {};
    for (const c of categoriesQuery.data || []) {
      m[String(c.id)] = c.name;
    }
    return m;
  }, [categoriesQuery.data]);

  const products = productsQuery.data?.products || [];
  const pagination = productsQuery.data?.pagination || {
    page: 1,
    total: 0,
    totalPages: 1,
    hasPreviousPage: false,
    hasNextPage: false,
  };

  const openCreateForm = () => {
    setFormMode("create");
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFieldErrors({});
    setFormError(null);
  };

  const openEditForm = (product) => {
    setFormMode("edit");
    setEditingId(product.id);
    setForm({
      category_id: product.category_id ? String(product.category_id) : "",
      sku: product.sku || "",
      name: product.name || "",
      description: product.description || "",
      price: String(product.price ?? ""),
      currency: product.currency || "INR",
      status: product.status || "draft",
    });
    setFieldErrors({});
    setFormError(null);
  };

  const closeForm = () => {
    setFormMode(null);
    setEditingId(null);
    setFieldErrors({});
    setFormError(null);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setFormError(null);

    const errors = validateProductForm(form);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setSaving(true);
    try {
      const payload = buildProductPayload(form);
      if (formMode === "create") {
        await productsApi.createProduct(payload);
        setTableNotice({ tone: "success", text: `Created product '${payload.name}'.` });
      } else {
        await productsApi.updateProduct(editingId, payload);
        setTableNotice({ tone: "success", text: `Updated product '${payload.name}'.` });
      }
      closeForm();
      queryClient.invalidateQueries({ queryKey: ["admin", "products"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
    } catch (err) {
      setFormError(normalizeApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickStatus = async (product, nextStatus) => {
    setBusyProductId(product.id);
    setTableNotice(null);
    try {
      await productsApi.updateProduct(product.id, { status: nextStatus });
      setTableNotice({
        tone: "success",
        text: `Updated '${product.name}' status to '${nextStatus}'.`,
      });
      queryClient.invalidateQueries({ queryKey: ["admin", "products"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
    } catch (err) {
      setTableNotice({ tone: "danger", text: getActionableErrorMessage(err) });
    } finally {
      setBusyProductId(null);
    }
  };

  const handleDelete = async (product) => {
    setBusyProductId(product.id);
    setTableNotice(null);
    try {
      await productsApi.deleteProduct(product.id);
      setConfirmDeleteId(null);
      setTableNotice({ tone: "info", text: `Deleted product '${product.name}'.` });
      queryClient.invalidateQueries({ queryKey: ["admin", "products"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
    } catch (err) {
      setTableNotice({ tone: "danger", text: getActionableErrorMessage(err) });
    } finally {
      setBusyProductId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-4 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Catalog Management
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">Products</h1>
        </div>
        <Button variant="primary" size="sm" onClick={openCreateForm}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          New Product
        </Button>
      </div>

      {tableNotice && <AlertBanner tone={tableNotice.tone}>{tableNotice.text}</AlertBanner>}

      {/* Create / Edit Form Panel */}
      {formMode && (
        <Card className="border-[#171717]/25 bg-[#F8F8F7]">
          <CardHeader className="flex items-center justify-between bg-white">
            <h2 className="text-[15px] font-semibold text-[#171717]">
              {formMode === "create" ? "Create Product" : `Edit Product #${editingId}`}
            </h2>
            <Button variant="ghost" size="sm" onClick={closeForm}>
              Close
            </Button>
          </CardHeader>
          <CardBody>
            {formError && (
              <AlertBanner tone="danger" title="Validation or save failed" className="mb-4">
                {getActionableErrorMessage(formError)}
              </AlertBanner>
            )}

            <form onSubmit={handleSave} noValidate className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Input
                label="SKU"
                placeholder="FC-AUDIO-001"
                value={form.sku}
                onChange={(e) => {
                  setForm((p) => ({ ...p, sku: e.target.value }));
                  if (fieldErrors.sku) setFieldErrors((p) => ({ ...p, sku: null }));
                }}
                error={fieldErrors.sku}
                required
              />

              <Input
                label="Product Name"
                placeholder="Reference Studio Monitor"
                value={form.name}
                onChange={(e) => {
                  setForm((p) => ({ ...p, name: e.target.value }));
                  if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: null }));
                }}
                error={fieldErrors.name}
                required
              />

              <Select
                label="Category"
                value={form.category_id}
                onChange={(e) => setForm((p) => ({ ...p, category_id: e.target.value }))}
              >
                <option value="">Uncategorized</option>
                {(categoriesQuery.data || []).map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </Select>

              <Input
                label="Price"
                inputMode="decimal"
                placeholder="1499.00"
                value={form.price}
                onChange={(e) => {
                  setForm((p) => ({ ...p, price: e.target.value }));
                  if (fieldErrors.price) setFieldErrors((p) => ({ ...p, price: null }));
                }}
                error={fieldErrors.price}
                required
              />

              <Input
                label="Currency"
                maxLength={3}
                value={form.currency}
                onChange={(e) => {
                  setForm((p) => ({ ...p, currency: e.target.value.toUpperCase() }));
                  if (fieldErrors.currency) setFieldErrors((p) => ({ ...p, currency: null }));
                }}
                error={fieldErrors.currency}
              />

              <Select
                label="Lifecycle Status"
                value={form.status}
                onChange={(e) => setForm((p) => ({ ...p, status: e.target.value }))}
                error={fieldErrors.status}
              >
                <option value="draft">Draft</option>
                <option value="active">Active</option>
                <option value="archived">Archived</option>
              </Select>

              <div className="sm:col-span-2 lg:col-span-3">
                <label
                  htmlFor="admin-product-description"
                  className="mb-1.5 block text-[13px] font-medium text-[#171717]"
                >
                  Description
                </label>
                <textarea
                  id="admin-product-description"
                  rows={3}
                  value={form.description}
                  onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                  placeholder="Optional product overview..."
                  className="w-full rounded-[6px] border border-[#E5E5E3] bg-white p-3 text-[14px] text-[#171717] placeholder:text-[#737373] focus:border-[#171717] focus:outline-none"
                />
              </div>

              <div className="flex items-center gap-2 sm:col-span-2 lg:col-span-3">
                <Button type="submit" variant="primary" loading={saving}>
                  {formMode === "create" ? "Create Product" : "Save Changes"}
                </Button>
                <Button type="button" variant="secondary" disabled={saving} onClick={closeForm}>
                  Cancel
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}

      {/* Search & Status Filters */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-wrap gap-2">
          {ADMIN_PRODUCT_STATUSES.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                setStatusFilter(opt.value);
                setPage(1);
              }}
              className={`h-8 rounded-[6px] border px-3 text-[12px] font-medium transition-colors ${
                statusFilter === opt.value
                  ? "border-[#171717] bg-[#171717] text-white"
                  : "border-[#E5E5E3] bg-white text-[#525252] hover:text-[#171717]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="w-full sm:w-64">
          <Input
            aria-label="Search admin products"
            placeholder="Filter by name or SKU..."
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      {productsQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Could not load catalog products"
          action={
            <Button variant="secondary" size="sm" onClick={() => productsQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(productsQuery.error)}
        </AlertBanner>
      )}

      {productsQuery.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : !productsQuery.isError && products.length === 0 ? (
        <EmptyState
          title="No products match the current filter"
          description="Create a new product or switch the status filter."
          action={
            <Button variant="primary" size="sm" onClick={openCreateForm}>
              New Product
            </Button>
          }
        />
      ) : (
        <>
          <TableContainer>
            <TableHead>
              <Tr>
                <Th>ID</Th>
                <Th>SKU</Th>
                <Th>Name</Th>
                <Th>Category</Th>
                <Th align="right">Price</Th>
                <Th>Status</Th>
                <Th>Updated</Th>
                <Th align="right">Actions</Th>
              </Tr>
            </TableHead>
            <tbody>
              {products.map((product) => {
                const isBusy = busyProductId === product.id;
                const isDeleting = confirmDeleteId === product.id;

                return (
                  <Tr key={product.id}>
                    <Td className="tabular-nums text-[#737373]">#{product.id}</Td>
                    <Td className="font-mono text-[12px]">{product.sku}</Td>
                    <Td className="max-w-[220px] truncate font-medium">{product.name}</Td>
                    <Td className="text-[#525252]">
                      {categoryMap[String(product.category_id)] || "—"}
                    </Td>
                    <Td align="right" className="tabular-nums font-medium">
                      {formatCurrency(product.price, product.currency)}
                    </Td>
                    <Td>
                      <Badge tone={PRODUCT_STATUS_TONE[product.status] || "neutral"}>
                        {product.status}
                      </Badge>
                    </Td>
                    <Td className="whitespace-nowrap text-[12px] text-[#525252]">
                      {formatDateTime(product.updated_at)}
                    </Td>
                    <Td align="right">
                      {isDeleting ? (
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            variant="destructive"
                            size="sm"
                            loading={isBusy}
                            onClick={() => handleDelete(product)}
                          >
                            Confirm
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          {product.status !== "active" && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => handleQuickStatus(product, "active")}
                            >
                              Activate
                            </Button>
                          )}
                          {product.status === "active" && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => handleQuickStatus(product, "archived")}
                            >
                              Archive
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Edit ${product.name}`}
                            onClick={() => openEditForm(product)}
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete ${product.name}`}
                            onClick={() => setConfirmDeleteId(product.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-[#B91C1C]" aria-hidden="true" />
                          </Button>
                        </div>
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </TableContainer>

          {pagination.totalPages > 1 && (
            <nav className="flex items-center justify-between pt-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasPreviousPage}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Previous
              </Button>
              <span className="tabular-nums text-[13px] text-[#525252]">
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasNextPage}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
