import { forwardRef, useId } from "react";

/**
 * Clean 40px single-line input with inline label, helper hint, and validation error support.
 */
export const Input = forwardRef(function Input(
  { label, error, hint, id, className = "", wrapperClassName = "", ...rest },
  ref
) {
  const autoId = useId();
  const inputId = id || autoId;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const describedBy = error ? errorId : hint ? hintId : undefined;

  return (
    <div className={`flex flex-col gap-1.5 ${wrapperClassName}`}>
      {label && (
        <label htmlFor={inputId} className="text-[13px] font-medium text-[#171717]">
          {label}
        </label>
      )}
      <input
        ref={ref}
        id={inputId}
        className={`h-10 w-full rounded-[6px] border bg-white px-3 text-[14px] text-[#171717] placeholder:text-[#595959] transition-colors focus:outline-none ${
          error
            ? "border-[#B91C1C] focus:border-[#B91C1C] focus:ring-1 focus:ring-[#B91C1C]/20"
            : "border-[#E5E5E3] hover:border-[#D4D4D0] focus:border-[#171717] focus:ring-1 focus:ring-[#171717]/10"
        } disabled:bg-[#F8F8F7] disabled:text-[#595959] ${className}`}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={describedBy}
        {...rest}
      />
      {error && (
        <p id={errorId} className="text-[12px] text-[#B91C1C]">
          {error}
        </p>
      )}
      {!error && hint && (
        <p id={hintId} className="text-[12px] text-[#595959]">
          {hint}
        </p>
      )}
    </div>
  );
});
