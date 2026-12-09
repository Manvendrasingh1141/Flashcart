/**
 * Flat hairline-bordered card container.
 */
export function Card({ children, className = "" }) {
  return (
    <div className={`rounded-[8px] border border-[#E5E5E3] bg-white ${className}`}>
      {children}
    </div>
  );
}

export function CardHeader({ children, className = "" }) {
  return (
    <div className={`border-b border-[#E5E5E3] px-5 py-4 ${className}`}>
      {children}
    </div>
  );
}

export function CardBody({ children, className = "" }) {
  return <div className={`p-5 ${className}`}>{children}</div>;
}
