import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { productsApi } from "../../api/index.js";
import { ProductCard } from "../../components/domain/ProductCard.jsx";
import {
  AlertBanner,
  Button,
  EmptyState,
  Input,
  Select,
  Skeleton,
} from "../../components/ui/index.js";
import { useDebouncedValue } from "../../hooks/useDebouncedValue.js";
import {
  PRODUCT_SORT_OPTIONS,
  parseProductSearchParams,
  validatePriceRange,
} from "../../utils/products.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function ProductsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const parsed = useMemo(() => parseProductSearchParams(searchParams), [searchParams]);

  const [searchInput, setSearchInput] = useState(parsed.search);
  const [minPriceInput, setMinPriceInput] = useState(parsed.minPrice);
  const [maxPriceInput, setMaxPriceInput] = useState(parsed.maxPrice);

  const debouncedSearch = useDebouncedValue(searchInput, 300);

  // Keep local inputs synchronized when user navigates via URL/QuickSearch/Back button
  useEffect(() => {
    setSearchInput(parsed.search);
    setMinPriceInput(parsed.minPrice);
    setMaxPriceInput(parsed.maxPrice);
  }, [parsed.search, parsed.minPrice, parsed.maxPrice]);

  // Push debounced search updates cleanly into URLSearchParams (resetting page to 1)
  useEffect(() => {
    const normalized = debouncedSearch.trim().slice(0, 100);
    if (normalized === parsed.search) return;
    const next = new URLSearchParams(searchParams);
    if (normalized) {
      next.set("search", normalized);
    } else {
      next.delete("search");
    }
    next.set("page", "1");
    setSearchParams(next, { replace: true });
  }, [debouncedSearch, parsed.search, searchParams, setSearchParams]);

  const priceValidationError = validatePriceRange(minPriceInput, maxPriceInput);

  const updateParams = (patch, { resetPage = true } = {}) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined || val === null || val === "") {
        next.delete(key);
      } else {
        next.set(key, String(val));
      }
    }
    if (resetPage) {
      next.set("page", "1");
    }
    setSearchParams(next);
  };

  const applyPriceFilter = (e) => {
    e.preventDefault();
    if (priceValidationError) return;
    updateParams({
      minPrice: minPriceInput.trim(),
      maxPrice: maxPriceInput.trim(),
    });
  };

  const resetAllFilters = () => {
    setSearchInput("");
    setMinPriceInput("");
    setMaxPriceInput("");
    setSearchParams(new URLSearchParams());
  };

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: ({ signal }) => productsApi.listCategories({ signal }),
  });

  const activePriceError = validatePriceRange(parsed.minPrice, parsed.maxPrice);

  const productsQuery = useQuery({
    queryKey: ["products", "list", parsed],
    enabled: !activePriceError,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      productsApi.listProducts(
        {
          page: parsed.page,
          limit: parsed.limit,
          search: parsed.search || undefined,
          categoryId: parsed.categoryId || undefined,
          minPrice: parsed.minPrice || undefined,
          maxPrice: parsed.maxPrice || undefined,
          sortBy: parsed.sortBy,
        },
        { signal }
      ),
  });

  const categoryMap = useMemo(() => {
    const map = {};
    for (const cat of categoriesQuery.data || []) {
      map[String(cat.id)] = cat.name;
    }
    return map;
  }, [categoriesQuery.data]);

  const products = productsQuery.data?.products || [];
  const pagination = productsQuery.data?.pagination || {
    page: 1,
    limit: parsed.limit,
    total: 0,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  };

  const hasActiveFilters = Boolean(
    parsed.search ||
      parsed.categoryId ||
      parsed.minPrice ||
      parsed.maxPrice ||
      parsed.sortBy !== "newest"
  );

  return (
    <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
      <div className="mb-6 flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Product Catalog
          </p>
          <h1 className="mt-1 text-[26px] font-semibold tracking-tight text-[#171717]">
            All Active Products
          </h1>
        </div>
        <p className="tabular-nums text-[13px] text-[#525252]">
          {productsQuery.isLoading ? "Loading catalog..." : `${pagination.total} matching items`}
        </p>
      </div>

      {/* Filter & Sort Controls */}
      <section className="mb-8 rounded-[8px] border border-[#E5E5E3] bg-[#F8F8F7] p-4 sm:p-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
          {/* Search */}
          <div className="md:col-span-4">
            <label htmlFor="catalog-search" className="mb-1.5 block text-[13px] font-medium text-[#171717]">
              Search
            </label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#737373]"
                aria-hidden="true"
              />
              <input
                id="catalog-search"
                type="search"
                maxLength={100}
                placeholder="Name, description, or SKU"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                className="h-10 w-full rounded-[6px] border border-[#E5E5E3] bg-white pr-8 pl-9 text-[14px] text-[#171717] placeholder:text-[#737373] focus:border-[#171717] focus:outline-none"
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchInput("")}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#737373] hover:text-[#171717]"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          {/* Category */}
          <div className="md:col-span-3">
            <Select
              label="Category"
              value={parsed.categoryId}
              onChange={(e) => updateParams({ categoryId: e.target.value })}
            >
              <option value="">All categories</option>
              {(categoriesQuery.data || []).map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </Select>
          </div>

          {/* Price Range */}
          <form onSubmit={applyPriceFilter} className="md:col-span-3">
            <span className="mb-1.5 block text-[13px] font-medium text-[#171717]">
              Price Range (INR)
            </span>
            <div className="flex items-center gap-2">
              <Input
                aria-label="Minimum price"
                placeholder="Min"
                inputMode="decimal"
                value={minPriceInput}
                onChange={(e) => setMinPriceInput(e.target.value)}
              />
              <Input
                aria-label="Maximum price"
                placeholder="Max"
                inputMode="decimal"
                value={maxPriceInput}
                onChange={(e) => setMaxPriceInput(e.target.value)}
              />
              <Button
                type="submit"
                variant="secondary"
                disabled={Boolean(priceValidationError)}
              >
                Apply
              </Button>
            </div>
            {priceValidationError && (
              <p className="mt-1 text-[12px] text-[#B91C1C]">{priceValidationError}</p>
            )}
          </form>

          {/* Sort */}
          <div className="md:col-span-2">
            <Select
              label="Sort by"
              value={parsed.sortBy}
              onChange={(e) => updateParams({ sortBy: e.target.value })}
            >
              {PRODUCT_SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {hasActiveFilters && (
          <div className="mt-4 flex items-center justify-end border-t border-[#E5E5E3] pt-3">
            <Button variant="ghost" size="sm" onClick={resetAllFilters}>
              Reset all filters
            </Button>
          </div>
        )}
      </section>

      {/* Error State */}
      {productsQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Failed to load catalog"
          className="mb-6"
          action={
            <Button variant="secondary" size="sm" onClick={() => productsQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(productsQuery.error)}
        </AlertBanner>
      )}

      {/* Results Grid */}
      {productsQuery.isLoading ? (
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="space-y-3 rounded-[8px] border border-[#E5E5E3] p-4">
              <Skeleton className="aspect-[4/3] w-full" />
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-1/3" />
            </div>
          ))}
        </div>
      ) : !productsQuery.isError && products.length === 0 ? (
        <EmptyState
          title="No matching products found"
          description="Try broadening your search term, clearing price limits, or switching categories."
          action={
            hasActiveFilters ? (
              <Button variant="secondary" onClick={resetAllFilters}>
                Reset filters
              </Button>
            ) : null
          }
        />
      ) : (
        <>
          <div
            className={`grid grid-cols-1 gap-5 transition-opacity sm:grid-cols-2 lg:grid-cols-4 ${
              productsQuery.isFetching ? "opacity-75" : "opacity-100"
            }`}
          >
            {products.map((product) => (
              <ProductCard
                key={product.id}
                product={product}
                categoryName={categoryMap[String(product.category_id)]}
              />
            ))}
          </div>

          {/* Pagination */}
          {pagination.totalPages > 1 && (
            <nav
              aria-label="Catalog pagination"
              className="mt-10 flex items-center justify-between border-t border-[#E5E5E3] pt-5"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasPreviousPage}
                onClick={() => updateParams({ page: pagination.page - 1 }, { resetPage: false })}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Previous
              </Button>

              <span className="tabular-nums text-[13px] text-[#525252]">
                Page <strong className="font-medium text-[#171717]">{pagination.page}</strong> of{" "}
                <strong className="font-medium text-[#171717]">{pagination.totalPages}</strong>
              </span>

              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasNextPage}
                onClick={() => updateParams({ page: pagination.page + 1 }, { resetPage: false })}
              >
                Next
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </main>
  );
}
