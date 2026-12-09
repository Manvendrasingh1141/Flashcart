import { Link } from "react-router-dom";
import { formatCurrency } from "../../utils/format.js";
import { getPrimaryProductImage } from "../../utils/products.js";
import { ProductImage } from "./ProductImage.jsx";

/**
 * Flat hairline-bordered commercial product card.
 */
export function ProductCard({ product, categoryName }) {
  const primaryImage = getPrimaryProductImage(product);

  return (
    <Link
      to={`/products/${product.id}`}
      className="group flex flex-col overflow-hidden rounded-[8px] border border-[#E5E5E3] bg-white transition-colors hover:border-[#D4D4D0]"
    >
      <ProductImage
        src={primaryImage?.image_url}
        alt={primaryImage?.alt_text || product.name}
        sku={product.sku}
        name={product.name}
      />

      <div className="flex flex-1 flex-col justify-between p-4">
        <div>
          <div className="flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wider text-[#737373]">
            <span className="min-w-0 truncate">{categoryName || "Catalog"}</span>
            <span className="max-w-[55%] truncate font-mono" title={product.sku}>
              {product.sku}
            </span>
          </div>
          <h3 className="mt-1.5 line-clamp-2 text-[15px] font-medium leading-snug text-[#171717]">
            {product.name}
          </h3>
        </div>

        <div className="mt-4 flex items-baseline justify-between border-t border-[#E5E5E3] pt-3">
          <span className="tabular-nums text-[15px] font-semibold text-[#171717]">
            {formatCurrency(product.price, product.currency)}
          </span>
          <span className="text-[12px] font-medium text-[#525252] group-hover:text-[#171717]">
            View details
          </span>
        </div>
      </div>
    </Link>
  );
}
