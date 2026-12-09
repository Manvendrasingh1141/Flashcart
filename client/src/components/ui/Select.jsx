import { forwardRef, useId } from "react";

/**
 * Matching 40px native select control with neutral borders and inline validation text.
 */
export const Select = forwardRef(function Select(
  { label, error, id, children, className = "", wrapperClassName = "", ...rest },
  ref
) {
  const autoId = useId();
  const selectId = id || autoId;
  const errorId = `${selectId}-error`;

  return (
    <div className={`flex flex-col gap-1.5 ${wrapperClassName}`}>
      {label && (
        <label htmlFor={selectId} className="text-[13px] font-medium text-[#171717]">
          {label}
        </label>
      )}
      <select
        ref={ref}
        id={selectId}
        className={`h-10 w-full rounded-[6px] border bg-white px-3 text-[14px] text-[#171717] transition-colors focus:outline-none ${
          error
            ? "border-[#B91C1C] focus:border-[#B91C1C]"
            : "border-[#E5E5E3] hover:border-[#D4D4D0] focus:border-[#171717]"
        } disabled:bg-[#F8F8F7] disabled:text-[#595959] ${className}`}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={error ? errorId : undefined}
        {...rest}
      >
        {children}
      </select>
      {error && (
        <p id={errorId} className="text-[12px] text-[#B91C1C]">
          {error}
        </p>
      )}
    </div>
  );
});
