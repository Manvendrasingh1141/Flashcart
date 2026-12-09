import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Plus, RefreshCw } from "lucide-react";
import { flashSalesApi, productsApi } from "../../api/index.js";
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
  getAllowedFlashSaleTransitions,
  validateEnrollItemForm,
} from "../../utils/admin.js";
import { FLASH_SALE_STATUS_META } from "../../utils/flashSales.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

const EMPTY_ENROLL_FORM = {
  product_id: "",
  flash_price: "",
  allocated_quantity: "10",
  max_per_user: "1",
};

export function AdminFlashSaleDetailPage() {
  const { id } = useParams();
  const queryClient = useQueryClient();

  const [pendingConfirmTransition, setPendingConfirmTransition] = useState(null);
  const [transitioning, setTransitioning] = useState(false);
  const [notice, setNotice] = useState(null);

  const [enrollForm, setEnrollForm] = useState(EMPTY_ENROLL_FORM);
  const [enrollErrors, setEnrollErrors] = useState({});
  const [enrollServerError, setEnrollServerError] = useState(null);
  const [enrolling, setEnrolling] = useState(false);

  const saleQuery = useQuery({
    queryKey: ["admin", "flash-sales", "detail", id],
    enabled: Boolean(id),
    queryFn: ({ signal }) => flashSalesApi.getAdminFlashSaleById(id, { signal }),
  });

  const activeProductsQuery = useQuery({
    queryKey: ["admin", "products", "active-lookup"],
    queryFn: ({ signal }) =>
      productsApi.listAdminProducts({ status: "active", page: 1, limit: 100 }, { signal }),
  });

  const sale = saleQuery.data || null;
  const activeProducts = activeProductsQuery.data?.products || [];

  const selectedProduct = useMemo(
    () => activeProducts.find((p) => String(p.id) === String(enrollForm.product_id)) || null,
    [activeProducts, enrollForm.product_id]
  );

  const handleTransition = async (targetStatus) => {
    if (!sale || transitioning) return;
    setTransitioning(true);
    setNotice(null);

    try {
      await flashSalesApi.updateStatus(sale.id, targetStatus);
      setPendingConfirmTransition(null);
      setNotice({
        tone: "success",
        text: `Flash sale transitioned to '${targetStatus}'.`,
      });
      await saleQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ["admin", "flash-sales"] });
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
      queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
    } catch (err) {
      setNotice({ tone: "danger", text: getActionableErrorMessage(err) });
    } finally {
      setTransitioning(false);
    }
  };

  const handleEnrollItem = async (e) => {
    e.preventDefault();
    setEnrollServerError(null);

    const errors = validateEnrollItemForm(
      enrollForm,
      selectedProduct ? Number(selectedProduct.price) : null
    );
    if (Object.keys(errors).length > 0) {
      setEnrollErrors(errors);
      return;
    }

    setEnrolling(true);
    try {
      await flashSalesApi.enrollItem(sale.id, {
        product_id: Number(enrollForm.product_id),
        flash_price: Number(Number(enrollForm.flash_price).toFixed(2)),
        allocated_quantity: Number.parseInt(enrollForm.allocated_quantity, 10),
        max_per_user: Number.parseInt(enrollForm.max_per_user, 10),
      });
      setEnrollForm(EMPTY_ENROLL_FORM);
      setEnrollErrors({});
      setNotice({ tone: "success", text: "Product enrolled in flash sale." });
      await saleQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
    } catch (err) {
      setEnrollServerError(normalizeApiError(err));
    } finally {
      setEnrolling(false);
    }
  };

  if (saleQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-6 w-52" />
        <Skeleton className="h-44 w-full" />
      </div>
    );
  }

  if (saleQuery.isError) {
    return (
      <AlertBanner
        tone="danger"
        title="Could not load flash sale"
        action={
          <Button variant="secondary" size="sm" onClick={() => saleQuery.refetch()}>
            Retry
          </Button>
        }
      >
        {getActionableErrorMessage(saleQuery.error)}
      </AlertBanner>
    );
  }

  if (!sale) return null;

  const badge = FLASH_SALE_STATUS_META[sale.status] || FLASH_SALE_STATUS_META.ended;
  const transitions = getAllowedFlashSaleTransitions(sale.status);
  const canEnroll = !["ended", "cancelled"].includes(sale.status);
  const enrolledItems = Array.isArray(sale.items) ? sale.items : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-4">
        <div>
          <Link
            to="/admin/flash-sales"
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#525252] hover:text-[#171717]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            All Flash Sales
          </Link>
          <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
            <h1 className="text-[24px] font-semibold text-[#171717]">{sale.title}</h1>
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </div>
        </div>

        <Button
          variant="secondary"
          size="sm"
          loading={saleQuery.isFetching}
          onClick={() => saleQuery.refetch()}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {notice && <AlertBanner tone={notice.tone}>{notice.text}</AlertBanner>}

      {/* Campaign Window & Lifecycle FSM Actions */}
      <Card>
        <CardHeader className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-[15px] font-medium text-[#171717]">Campaign Schedule & Lifecycle</h2>
            <p className="text-[12px] text-[#737373]">
              {formatDateTime(sale.start_time)} — {formatDateTime(sale.end_time)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {transitions.length === 0 ? (
              <span className="text-[12px] font-medium text-[#737373]">
                Terminal state ({sale.status})
              </span>
            ) : (
              transitions.map((action) => (
                <Button
                  key={action.target}
                  variant={action.variant}
                  size="sm"
                  disabled={transitioning}
                  onClick={() =>
                    action.destructive
                      ? setPendingConfirmTransition(action)
                      : handleTransition(action.target)
                  }
                >
                  {action.label}
                </Button>
              ))
            )}
          </div>
        </CardHeader>

        {pendingConfirmTransition && (
          <CardBody className="border-t border-[#FECACA] bg-[#FEF2F2]">
            <div className="flex flex-wrap items-center justify-between gap-3 text-[13px] text-[#B91C1C]">
              <p className="font-medium">
                Confirm permanent transition to <strong>{pendingConfirmTransition.target}</strong>? Terminal campaigns cannot be reopened.
              </p>
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  loading={transitioning}
                  onClick={() => handleTransition(pendingConfirmTransition.target)}
                >
                  Confirm {pendingConfirmTransition.label}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={transitioning}
                  onClick={() => setPendingConfirmTransition(null)}
                >
                  Keep Current State
                </Button>
              </div>
            </div>
          </CardBody>
        )}

        {sale.description && (
          <CardBody className="text-[13px] text-[#525252]">{sale.description}</CardBody>
        )}
      </Card>

      {/* Enroll New Product Item */}
      {canEnroll && (
        <Card className="bg-[#F8F8F7]">
          <CardHeader className="bg-white">
            <h2 className="text-[15px] font-medium text-[#171717]">Enroll Active Product</h2>
          </CardHeader>
          <CardBody>
            {enrollServerError && (
              <AlertBanner tone="danger" title="Enrollment failed" className="mb-4">
                {getActionableErrorMessage(enrollServerError)}
              </AlertBanner>
            )}

            <form onSubmit={handleEnrollItem} noValidate className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <div className="lg:col-span-2">
                <Select
                  label="Active Product"
                  value={enrollForm.product_id}
                  onChange={(e) => {
                    setEnrollForm((p) => ({ ...p, product_id: e.target.value }));
                    if (enrollErrors.product_id) setEnrollErrors((p) => ({ ...p, product_id: null }));
                  }}
                  error={enrollErrors.product_id}
                >
                  <option value="">Select active product...</option>
                  {activeProducts.map((prod) => (
                    <option key={prod.id} value={prod.id}>
                      {prod.sku} — {prod.name} ({formatCurrency(prod.price, prod.currency)})
                    </option>
                  ))}
                </Select>
              </div>

              <Input
                label="Flash Price"
                inputMode="decimal"
                placeholder={selectedProduct ? `< ${selectedProduct.price}` : "499.00"}
                value={enrollForm.flash_price}
                onChange={(e) => {
                  setEnrollForm((p) => ({ ...p, flash_price: e.target.value }));
                  if (enrollErrors.flash_price) setEnrollErrors((p) => ({ ...p, flash_price: null }));
                }}
                error={enrollErrors.flash_price}
              />

              <Input
                label="Allocated Qty"
                inputMode="numeric"
                value={enrollForm.allocated_quantity}
                onChange={(e) => {
                  setEnrollForm((p) => ({ ...p, allocated_quantity: e.target.value }));
                  if (enrollErrors.allocated_quantity)
                    setEnrollErrors((p) => ({ ...p, allocated_quantity: null }));
                }}
                error={enrollErrors.allocated_quantity}
              />

              <Input
                label="Max Per User"
                inputMode="numeric"
                value={enrollForm.max_per_user}
                onChange={(e) => {
                  setEnrollForm((p) => ({ ...p, max_per_user: e.target.value }));
                  if (enrollErrors.max_per_user) setEnrollErrors((p) => ({ ...p, max_per_user: null }));
                }}
                error={enrollErrors.max_per_user}
              />

              <div className="sm:col-span-2 lg:col-span-5">
                <Button type="submit" variant="primary" size="sm" loading={enrolling}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Enroll Product
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}

      {/* Enrolled Items Table */}
      <section className="space-y-3">
        <h2 className="text-[16px] font-semibold text-[#171717]">
          Enrolled Items ({enrolledItems.length})
        </h2>

        {enrolledItems.length === 0 ? (
          <EmptyState
            title="No items enrolled yet"
            description="Enroll active catalog products above with a discounted flash price and inventory allocation."
          />
        ) : (
          <TableContainer>
            <TableHead>
              <Tr>
                <Th>Item ID</Th>
                <Th>SKU</Th>
                <Th>Product</Th>
                <Th align="right">Regular</Th>
                <Th align="right">Flash Price</Th>
                <Th align="right">Allocated</Th>
                <Th align="right">Reserved</Th>
                <Th align="right">Sold</Th>
                <Th align="right">Max/User</Th>
              </Tr>
            </TableHead>
            <tbody>
              {enrolledItems.map((item) => (
                <Tr key={item.id}>
                  <Td className="tabular-nums text-[#737373]">#{item.id}</Td>
                  <Td className="font-mono text-[12px]">{item.product_sku}</Td>
                  <Td className="font-medium">{item.product_name}</Td>
                  <Td align="right" className="tabular-nums text-[#737373]">
                    {formatCurrency(item.regular_price, "INR")}
                  </Td>
                  <Td align="right" className="tabular-nums font-semibold text-[#C2410C]">
                    {formatCurrency(item.flash_price, "INR")}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {item.allocated_quantity}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {item.reserved_quantity}
                  </Td>
                  <Td align="right" className="tabular-nums font-medium">
                    {item.sold_quantity}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {item.max_per_user}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </TableContainer>
        )}
      </section>
    </div>
  );
}
