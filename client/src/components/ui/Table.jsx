/**
 * Responsive horizontal-scroll wrapper and flat editorial table components for admin & order lists.
 */
export function TableContainer({ children, className = "" }) {
  return (
    <div className={`overflow-x-auto rounded-[8px] border border-[#E5E5E3] bg-white ${className}`}>
      <table className="w-full border-collapse text-left text-[13px]">{children}</table>
    </div>
  );
}

export function TableHead({ children }) {
  return (
    <thead className="border-b border-[#E5E5E3] bg-[#F8F8F7] text-[11px] font-medium uppercase tracking-wider text-[#525252]">
      {children}
    </thead>
  );
}

export function Th({ children, className = "", align = "left" }) {
  const alignClass = align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left";
  return <th className={`px-4 py-3 whitespace-nowrap ${alignClass} ${className}`}>{children}</th>;
}

export function Tr({ children, className = "" }) {
  return (
    <tr className={`border-b border-[#E5E5E3] last:border-b-0 hover:bg-[#F8F8F7]/60 ${className}`}>
      {children}
    </tr>
  );
}

export function Td({ children, className = "", align = "left" }) {
  const alignClass = align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left";
  return <td className={`px-4 py-3 text-[#171717] ${alignClass} ${className}`}>{children}</td>;
}
