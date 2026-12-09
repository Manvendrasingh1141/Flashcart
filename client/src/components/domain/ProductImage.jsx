import { useEffect, useState } from "react";

/**
 * Consistent ratio product media container with neutral SKU/initials fallback when no image is available.
 */
export function ProductImage({
  src,
  alt,
  sku,
  name,
  aspectClass = "aspect-[4/3]",
  compact = false,
  className = "",
}) {
  const [failed, setFailed] = useState(false);

  // Reset failed flag cleanly whenever thumbnail or product changes
  useEffect(() => {
    setFailed(false);
  }, [src]);

  const initials = String(name || sku || "FC")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");

  const showImage = Boolean(src) && !failed;
  const fallbackLabel =
    alt ||
    (sku ? `${name || "Product"} placeholder (SKU ${sku})` : name || "Product image placeholder");

  return (
    <div
      className={`relative overflow-hidden bg-[#F1F1EF] ${aspectClass} ${className}`}
    >
      {showImage ? (
        <img
          src={src}
          alt={alt || name || "Product image"}
          onError={() => setFailed(true)}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover object-center transition-transform duration-200 group-hover:scale-[1.02]"
        />
      ) : (
        <div
          role="img"
          aria-label={fallbackLabel}
          title={sku || fallbackLabel}
          className={`flex h-full w-full min-w-0 flex-col items-center justify-center overflow-hidden text-center ${
            compact ? "gap-0.5 px-1.5" : "gap-1 px-4"
          }`}
        >
          <span
            aria-hidden="true"
            className={`${
              compact ? "text-[13px] leading-none" : "text-[18px]"
            } font-semibold tracking-wider text-[#525252]`}
          >
            {initials || "FC"}
          </span>
          {sku && (
            <span
              aria-hidden="true"
              title={sku}
              className={`block max-w-full truncate font-mono font-medium uppercase text-[#595959] ${
                compact ? "text-[9px] tracking-wide" : "text-[11px] tracking-widest"
              }`}
            >
              {sku}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
