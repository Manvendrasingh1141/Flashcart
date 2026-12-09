import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, ShoppingBag } from "lucide-react";
import { productsApi } from "../../api/index.js";
import { ProductImage } from "../../components/domain/ProductImage.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import { useCart } from "../../state/cart.context.jsx";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function ProductDetailPage() {
  const { productId } = useParams();
  const { addCatalogItem } = useCart();
  const [selectedImageUrl, setSelectedImageUrl] = useState(null);
  const [quantity, setQuantity] = useState(1);
  const [addedFeedback, setAddedFeedback] = useState(false);

  const productQuery = useQuery({
    queryKey: ["products", "detail", productId],
    queryFn: ({ signal }) => productsApi.getProductById(productId, { signal }),
    enabled: Boolean(productId),
  });

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: ({ signal }) => productsApi.listCategories({ signal }),
  });

  const product = productQuery.data;
  const images = useMemo(
    () => (Array.isArray(product?.images) ? product.images : []),
    [product?.images]
  );

  useEffect(() => {
    const primary = images.find((img) => img.is_primary) || images[0] || null;
    setSelectedImageUrl(primary?.image_url || null);
  }, [images, productId]);

  const categoryName = useMemo(() => {
    if (!product?.category_id || !categoriesQuery.data) return null;
    return categoriesQuery.data.find((c) => String(c.id) === String(product.category_id))?.name || null;
  }, [product?.category_id, categoriesQuery.data]);

  if (productQuery.isLoading) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8">
        <Skeleton className="mb-6 h-4 w-48" />
        <div className="grid gap-10 lg:grid-cols-2">
          <Skeleton className="aspect-[4/3] w-full" />
          <div className="space-y-4">
            <Skeleton className="h-6 w-1/4" />
            <Skeleton className="h-9 w-3/4" />
            <Skeleton className="h-7 w-1/3" />
            <Skeleton className="h-28 w-full" />
          </div>
        </div>
      </main>
    );
  }

  if (productQuery.isError) {
    const isNotFound = productQuery.error?.status === 404 || productQuery.error?.status === 400;
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        {isNotFound ? (
          <EmptyState
            title="Product unavailable"
            description="This product does not exist or is no longer active in the catalog."
            action={
              <Link to="/products">
                <Button variant="primary">Browse active catalog</Button>
              </Link>
            }
          />
        ) : (
          <AlertBanner
            tone="danger"
            title="Could not load product"
            action={
              <Button variant="secondary" size="sm" onClick={() => productQuery.refetch()}>
                Retry
              </Button>
            }
          >
            {getActionableErrorMessage(productQuery.error)}
          </AlertBanner>
        )}
      </main>
    );
  }

  if (!product) return null;

  const activeImg = images.find((img) => img.image_url === selectedImageUrl) || images[0] || null;

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8">
      <nav aria-label="Breadcrumb" className="mb-6 flex items-center gap-2 text-[13px] text-[#525252]">
        <Link to="/" className="hover:text-[#171717]">
          Home
        </Link>
        <span>/</span>
        <Link to="/products" className="hover:text-[#171717]">
          Catalog
        </Link>
        <span>/</span>
        <span className="truncate text-[#171717]">{product.name}</span>
      </nav>

      <div className="grid gap-10 lg:grid-cols-12">
        {/* Product Media Gallery */}
        <div className="space-y-3 lg:col-span-6">
          <div className="overflow-hidden rounded-[8px] border border-[#E5E5E3]">
            <ProductImage
              src={activeImg?.image_url}
              alt={activeImg?.alt_text || product.name}
              sku={product.sku}
              name={product.name}
              aspectClass="aspect-[4/3]"
            />
          </div>

          {images.length > 1 && (
            <div className="grid grid-cols-5 gap-2.5">
              {images.map((img) => {
                const isSelected = img.image_url === activeImg?.image_url;
                return (
                  <button
                    key={img.id || img.image_url}
                    type="button"
                    onClick={() => setSelectedImageUrl(img.image_url)}
                    className={`overflow-hidden rounded-[6px] border transition-colors ${
                      isSelected ? "border-[#171717]" : "border-[#E5E5E3] hover:border-[#D4D4D0]"
                    }`}
                  >
                    <ProductImage
                      src={img.image_url}
                      alt={img.alt_text || product.name}
                      sku={product.sku}
                      name={product.name}
                      aspectClass="aspect-square"
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Product Details */}
        <div className="flex flex-col justify-between lg:col-span-6">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              {categoryName && <Badge tone="neutral">{categoryName}</Badge>}
              <Badge tone="success">{product.status}</Badge>
              <span className="text-[12px] font-medium uppercase tracking-wider text-[#737373]">
                SKU: {product.sku}
              </span>
            </div>

            <h1 className="mt-3 text-[28px] font-semibold leading-tight tracking-tight text-[#171717]">
              {product.name}
            </h1>

            <p className="mt-4 tabular-nums text-[24px] font-semibold text-[#171717]">
              {formatCurrency(product.price, product.currency)}
            </p>

            <div className="mt-6 border-t border-[#E5E5E3] pt-5">
              <h2 className="text-[12px] font-medium uppercase tracking-wider text-[#737373]">
                Overview
              </h2>
              <p className="mt-2 whitespace-pre-line text-[15px] leading-relaxed text-[#525252]">
                {product.description || "No detailed description provided by the catalog."}
              </p>
            </div>

            <dl className="mt-6 grid grid-cols-2 gap-4 rounded-[8px] border border-[#E5E5E3] bg-[#F8F8F7] p-4 text-[13px]">
              <div>
                <dt className="text-[#737373]">Catalog ID</dt>
                <dd className="mt-0.5 tabular-nums font-medium text-[#171717]">#{product.id}</dd>
              </div>
              <div>
                <dt className="text-[#737373]">Currency</dt>
                <dd className="mt-0.5 font-medium text-[#171717]">{product.currency || "INR"}</dd>
              </div>
              <div>
                <dt className="text-[#737373]">Published</dt>
                <dd className="mt-0.5 text-[#171717]">{formatDateTime(product.created_at)}</dd>
              </div>
              <div>
                <dt className="text-[#737373]">Updated</dt>
                <dd className="mt-0.5 text-[#171717]">{formatDateTime(product.updated_at)}</dd>
              </div>
            </dl>
          </div>

          <div className="mt-8 space-y-3 border-t border-[#E5E5E3] pt-6">
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex h-10 items-center rounded-[6px] border border-[#E5E5E3] bg-white">
                <button
                  type="button"
                  aria-label="Decrease quantity"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="h-full w-9 text-[15px] hover:bg-[#F8F8F7]"
                >
                  -
                </button>
                <span className="w-9 text-center tabular-nums text-[14px] font-medium">
                  {quantity}
                </span>
                <button
                  type="button"
                  aria-label="Increase quantity"
                  onClick={() => setQuantity((q) => Math.min(99, q + 1))}
                  className="h-full w-9 text-[15px] hover:bg-[#F8F8F7]"
                >
                  +
                </button>
              </div>

              <Button
                variant="primary"
                onClick={() => {
                  addCatalogItem(product, quantity);
                  setAddedFeedback(true);
                }}
              >
                {addedFeedback ? (
                  <>
                    <Check className="h-4 w-4" aria-hidden="true" />
                    Added to Bag
                  </>
                ) : (
                  <>
                    <ShoppingBag className="h-4 w-4" aria-hidden="true" />
                    Add to Bag
                  </>
                )}
              </Button>

              {addedFeedback && (
                <Link to="/cart">
                  <Button variant="secondary">View Bag</Button>
                </Link>
              )}

              <Link to="/products">
                <Button variant="ghost">
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  Back to Catalog
                </Button>
              </Link>
            </div>
            <p className="mt-2.5 text-[12px] text-[#737373]">
              Saves this item to your bag for live price and status tracking. Direct checkout and inventory reservation are currently supported for active Flash Drops.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}
