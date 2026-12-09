import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Zap } from "lucide-react";
import { flashSalesApi, productsApi } from "../../api/index.js";
import { ProductCard } from "../../components/domain/ProductCard.jsx";
import { FlashSaleCountdown } from "../../components/domain/FlashSaleCountdown.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import { formatDateTime } from "../../utils/format.js";

export function HomePage() {
  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: ({ signal }) => productsApi.listCategories({ signal }),
  });

  const featuredProductsQuery = useQuery({
    queryKey: ["products", "featured"],
    queryFn: ({ signal }) =>
      productsApi.listProducts({ page: 1, limit: 8, sortBy: "newest" }, { signal }),
  });

  const activeSalesQuery = useQuery({
    queryKey: ["flash-sales", "home-active"],
    queryFn: ({ signal }) =>
      flashSalesApi.listPublicFlashSales({ status: "active", page: 1, limit: 3 }, { signal }),
  });

  const categoryMap = useMemo(() => {
    const map = {};
    for (const cat of categoriesQuery.data || []) {
      map[String(cat.id)] = cat.name;
    }
    return map;
  }, [categoriesQuery.data]);

  const products = featuredProductsQuery.data?.products || [];
  const activeSales = activeSalesQuery.data?.flash_sales || [];
  const categories = categoriesQuery.data || [];

  return (
    <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
      {/* Editorial Hero */}
      <section className="rounded-[8px] border border-[#E5E5E3] bg-[#F8F8F7] px-6 py-10 sm:px-10 sm:py-14">
        <div className="max-w-2xl">
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            FlashCart Storefront
          </p>
          <h1 className="mt-2 text-[30px] font-semibold tracking-tight text-[#171717] sm:text-[36px]">
            Curated catalog & limited-allocation flash drops.
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-[#525252]">
            Explore verified hardware and essentials in the active catalog, or reserve timed flash-sale releases backed by atomic inventory holds.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link to="/products">
              <Button variant="primary" size="lg">
                Browse Catalog
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </Link>
            <Link to="/flash-sales">
              <Button variant="secondary" size="lg">
                View Flash Drops
              </Button>
            </Link>
          </div>
        </div>

        {categories.length > 0 && (
          <div className="mt-8 flex flex-wrap items-center gap-2 border-t border-[#E5E5E3] pt-5">
            <span className="mr-1 text-[12px] font-medium text-[#737373]">Categories:</span>
            {categories.map((cat) => (
              <Link
                key={cat.id}
                to={`/products?categoryId=${cat.id}`}
                className="rounded-[4px] border border-[#E5E5E3] bg-white px-2.5 py-1 text-[12px] font-medium text-[#525252] transition-colors hover:border-[#171717] hover:text-[#171717]"
              >
                {cat.name}
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Active Flash Drops Preview */}
      {(activeSalesQuery.isLoading || activeSales.length > 0) && (
        <section className="mt-12">
          <div className="mb-5 flex items-baseline justify-between border-b border-[#E5E5E3] pb-3">
            <div>
              <h2 className="text-[20px] font-semibold text-[#171717]">Live Flash Drops</h2>
              <p className="mt-0.5 text-[13px] text-[#525252]">
                Currently active promotional events reported by the server.
              </p>
            </div>
            <Link
              to="/flash-sales"
              className="text-[13px] font-medium text-[#C2410C] hover:text-[#9A3412]"
            >
              All drops
            </Link>
          </div>

          {activeSalesQuery.isLoading ? (
            <div className="grid gap-4 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-32 w-full" />
              ))}
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {activeSales.map((sale) => (
                <Link
                  key={sale.id}
                  to={`/flash-sales/${sale.id}`}
                  className="flex flex-col justify-between rounded-[8px] border border-[#E5E5E3] bg-white p-5 transition-colors hover:border-[#D4D4D0]"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone="accent">
                        <Zap className="mr-1 h-3 w-3" aria-hidden="true" />
                        {sale.status}
                      </Badge>
                      <span className="tabular-nums text-[12px] text-[#737373]">
                        {sale.item_count} {sale.item_count === 1 ? "item" : "items"}
                      </span>
                    </div>
                    <h3 className="mt-3 text-[16px] font-medium text-[#171717]">{sale.title}</h3>
                    {sale.description && (
                      <p className="mt-1 line-clamp-2 text-[13px] text-[#525252]">
                        {sale.description}
                      </p>
                    )}
                  </div>
                  <div className="mt-4 space-y-2 border-t border-[#E5E5E3] pt-3 text-[12px] text-[#737373]">
                    <FlashSaleCountdown
                      targetIso={sale.end_time}
                      label="Ends in"
                      onExpire={() => activeSalesQuery.refetch()}
                    />
                    <p>Ends {formatDateTime(sale.end_time)}</p>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Latest Active Catalog */}
      <section className="mt-12">
        <div className="mb-5 flex items-baseline justify-between border-b border-[#E5E5E3] pb-3">
          <div>
            <h2 className="text-[20px] font-semibold text-[#171717]">Latest Catalog</h2>
            <p className="mt-0.5 text-[13px] text-[#525252]">
              Active catalog listings synced directly from inventory.
            </p>
          </div>
          <Link
            to="/products"
            className="text-[13px] font-medium text-[#171717] underline underline-offset-4"
          >
            View all products
          </Link>
        </div>

        {featuredProductsQuery.isError && (
          <AlertBanner
            tone="danger"
            title="Could not load products"
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => featuredProductsQuery.refetch()}
              >
                Retry
              </Button>
            }
          >
            {featuredProductsQuery.error?.message || "Please try again."}
          </AlertBanner>
        )}

        {featuredProductsQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="space-y-3 rounded-[8px] border border-[#E5E5E3] p-4">
                <Skeleton className="aspect-[4/3] w-full" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/3" />
              </div>
            ))}
          </div>
        ) : !featuredProductsQuery.isError && products.length === 0 ? (
          <EmptyState
            title="No active products published yet"
            description="Check back soon or ask an administrator to publish products to the active catalog."
          />
        ) : (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {products.map((product) => (
              <ProductCard
                key={product.id}
                product={product}
                categoryName={categoryMap[String(product.category_id)]}
              />
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
