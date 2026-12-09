import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { flashSalesApi } from "../../api/index.js";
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
import {
  ADMIN_FLASH_SALE_STATUSES,
  toLocalDateTimeInputValue,
  validateFlashSaleForm,
} from "../../utils/admin.js";
import { FLASH_SALE_STATUS_META } from "../../utils/flashSales.js";
import { formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

function buildDefaultCampaignForm() {
  const start = new Date(Date.now() + 10 * 60 * 1000);
  const end = new Date(Date.now() + 2 * 60 * 60 * 1000);
  return {
    title: "",
    description: "",
    start_time: toLocalDateTimeInputValue(start),
    end_time: toLocalDateTimeInputValue(end),
    status: "scheduled",
  };
}

export function AdminFlashSalesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [form, setForm] = useState(() => buildDefaultCampaignForm());
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [creating, setCreating] = useState(false);

  const salesQuery = useQuery({
    queryKey: ["admin", "flash-sales", { statusFilter, page }],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      flashSalesApi.listAdminFlashSales({ status: statusFilter, page, limit: 15 }, { signal }),
  });

  const sales = salesQuery.data?.flash_sales || [];
  const pagination = salesQuery.data?.pagination || {
    page: 1,
    total: 0,
    total_pages: 1,
  };

  const handleOpenCreate = () => {
    setForm(buildDefaultCampaignForm());
    setFieldErrors({});
    setFormError(null);
    setShowCreateForm(true);
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    setFormError(null);

    const errors = validateFlashSaleForm(form);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setCreating(true);
    try {
      const created = await flashSalesApi.createFlashSale({
        title: form.title.trim(),
        description: form.description.trim() || null,
        start_time: new Date(form.start_time).toISOString(),
        end_time: new Date(form.end_time).toISOString(),
        status: form.status,
      });
      setShowCreateForm(false);
      queryClient.invalidateQueries({ queryKey: ["admin", "flash-sales"] });
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
      queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
      if (created?.id) {
        navigate(`/admin/flash-sales/${created.id}`);
      }
    } catch (err) {
      setFormError(normalizeApiError(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-4 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Promotional Campaigns
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">Flash Sales</h1>
        </div>
        <Button variant="primary" size="sm" onClick={handleOpenCreate}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          New Flash Sale
        </Button>
      </div>

      {showCreateForm && (
        <Card className="border-[#171717]/25 bg-[#F8F8F7]">
          <CardHeader className="flex items-center justify-between bg-white">
            <h2 className="text-[15px] font-semibold text-[#171717]">Create Flash Sale Campaign</h2>
            <Button variant="ghost" size="sm" onClick={() => setShowCreateForm(false)}>
              Close
            </Button>
          </CardHeader>
          <CardBody>
            {formError && (
              <AlertBanner tone="danger" title="Campaign creation failed" className="mb-4">
                {getActionableErrorMessage(formError)}
              </AlertBanner>
            )}

            <form onSubmit={handleCreate} noValidate className="grid gap-4 sm:grid-cols-2">
              <Input
                label="Campaign Title"
                placeholder="Midnight Audio Drop"
                value={form.title}
                onChange={(e) => {
                  setForm((p) => ({ ...p, title: e.target.value }));
                  if (fieldErrors.title) setFieldErrors((p) => ({ ...p, title: null }));
                }}
                error={fieldErrors.title}
                required
              />

              <Select
                label="Initial Status"
                value={form.status}
                onChange={(e) => setForm((p) => ({ ...p, status: e.target.value }))}
              >
                <option value="scheduled">Scheduled</option>
                <option value="active">Active immediately</option>
              </Select>

              <Input
                label="Start Time"
                type="datetime-local"
                value={form.start_time}
                onChange={(e) => {
                  setForm((p) => ({ ...p, start_time: e.target.value }));
                  if (fieldErrors.start_time) setFieldErrors((p) => ({ ...p, start_time: null }));
                }}
                error={fieldErrors.start_time}
                required
              />

              <Input
                label="End Time"
                type="datetime-local"
                value={form.end_time}
                onChange={(e) => {
                  setForm((p) => ({ ...p, end_time: e.target.value }));
                  if (fieldErrors.end_time) setFieldErrors((p) => ({ ...p, end_time: null }));
                }}
                error={fieldErrors.end_time}
                required
              />

              <div className="sm:col-span-2">
                <label
                  htmlFor="admin-sale-description"
                  className="mb-1.5 block text-[13px] font-medium text-[#171717]"
                >
                  Description
                </label>
                <textarea
                  id="admin-sale-description"
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                  placeholder="Optional campaign notes..."
                  className="w-full rounded-[6px] border border-[#E5E5E3] bg-white p-3 text-[14px] text-[#171717] focus:border-[#171717] focus:outline-none"
                />
              </div>

              <div className="flex items-center gap-2 sm:col-span-2">
                <Button type="submit" variant="primary" loading={creating}>
                  Create & Enroll Items
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={creating}
                  onClick={() => setShowCreateForm(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}

      {/* Status Filter Pills */}
      <div className="flex flex-wrap gap-2">
        {ADMIN_FLASH_SALE_STATUSES.map((opt) => (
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

      {salesQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Could not load flash sales"
          action={
            <Button variant="secondary" size="sm" onClick={() => salesQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(salesQuery.error)}
        </AlertBanner>
      )}

      {salesQuery.isLoading ? (
        <Skeleton className="h-60 w-full" />
      ) : !salesQuery.isError && sales.length === 0 ? (
        <EmptyState
          title="No flash-sale campaigns found"
          description="Create a scheduled or active drop to enroll products and manage inventory."
          action={
            <Button variant="primary" size="sm" onClick={handleOpenCreate}>
              New Flash Sale
            </Button>
          }
        />
      ) : (
        <>
          <TableContainer>
            <TableHead>
              <Tr>
                <Th>ID</Th>
                <Th>Title</Th>
                <Th>Status</Th>
                <Th align="right">Items</Th>
                <Th>Start Time</Th>
                <Th>End Time</Th>
                <Th align="right">Manage</Th>
              </Tr>
            </TableHead>
            <tbody>
              {sales.map((sale) => {
                const badge = FLASH_SALE_STATUS_META[sale.status] || FLASH_SALE_STATUS_META.ended;
                return (
                  <Tr key={sale.id}>
                    <Td className="tabular-nums text-[#737373]">#{sale.id}</Td>
                    <Td className="font-medium">{sale.title}</Td>
                    <Td>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </Td>
                    <Td align="right" className="tabular-nums">
                      {sale.item_count}
                    </Td>
                    <Td className="whitespace-nowrap text-[12px] text-[#525252]">
                      {formatDateTime(sale.start_time)}
                    </Td>
                    <Td className="whitespace-nowrap text-[12px] text-[#525252]">
                      {formatDateTime(sale.end_time)}
                    </Td>
                    <Td align="right">
                      <Link to={`/admin/flash-sales/${sale.id}`}>
                        <Button variant="secondary" size="sm">
                          Manage
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </Link>
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </TableContainer>

          {pagination.total_pages > 1 && (
            <nav className="flex items-center justify-between pt-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Previous
              </Button>
              <span className="tabular-nums text-[13px] text-[#525252]">
                Page {pagination.page} of {pagination.total_pages}
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={page >= pagination.total_pages}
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
