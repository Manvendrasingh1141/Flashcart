/**
 * Clean neutral empty state for zero-result lists and unavailable resource views.
 */
export function EmptyState({ title, description, action, className = "" }) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-[8px] border border-[#E5E5E3] bg-[#F8F8F7] px-6 py-12 text-center ${className}`}
    >
      <h3 className="text-[15px] font-medium text-[#171717]">{title}</h3>
      {description && (
        <p className="mt-1.5 max-w-md text-[13px] text-[#525252]">{description}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
