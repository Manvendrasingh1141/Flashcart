/**
 * Subtle neutral loading skeleton respecting prefers-reduced-motion.
 */
export function Skeleton({ className = "" }) {
  return (
    <div
      aria-hidden="true"
      className={`animate-pulse motion-reduce:animate-none rounded-[6px] bg-[#F1F1EF] ${className}`}
    />
  );
}
