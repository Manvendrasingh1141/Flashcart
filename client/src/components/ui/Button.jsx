import { Loader2 } from "lucide-react";

const VARIANT_CLASSES = {
  primary: "bg-[#171717] text-white border border-[#171717] hover:bg-[#262626]",
  accent: "bg-[#C2410C] text-white border border-[#C2410C] hover:bg-[#9A3412]",
  secondary: "bg-white text-[#171717] border border-[#E5E5E3] hover:bg-[#F8F8F7] hover:border-[#D4D4D0]",
  destructive: "bg-white text-[#B91C1C] border border-[#FECACA] hover:bg-[#FEF2F2]",
  ghost: "bg-transparent text-[#525252] border border-transparent hover:bg-[#F8F8F7] hover:text-[#171717]",
};

const SIZE_CLASSES = {
  sm: "h-[34px] px-3 text-[13px]",
  md: "h-10 px-4 text-[14px]",
  lg: "h-11 px-5 text-[15px]",
};

/**
 * Restrained editorial button supporting disabled/loading states without layout shift.
 */
export function Button({
  children,
  variant = "primary",
  size = "md",
  loading = false,
  disabled = false,
  type = "button",
  className = "",
  ...rest
}) {
  const isDisabled = disabled || loading;

  return (
    <button
      type={type}
      disabled={isDisabled}
      className={`inline-flex items-center justify-center gap-2 rounded-[6px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#171717] disabled:opacity-55 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant] || VARIANT_CLASSES.primary} ${SIZE_CLASSES[size] || SIZE_CLASSES.md} ${className}`}
      {...rest}
    >
      {loading && (
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      )}
      {children}
    </button>
  );
}
