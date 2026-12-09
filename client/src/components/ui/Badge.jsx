const TONE_CLASSES = {
  neutral: "bg-[#F1F1EF] text-[#525252] border-[#E5E5E3]",
  accent: "bg-[#FFF7ED] text-[#C2410C] border-[#FED7AA]",
  success: "bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]",
  warning: "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]",
  danger: "bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]",
};

/**
 * Compact semantic status pill.
 */
export function Badge({ children, tone = "neutral", className = "" }) {
  return (
    <span
      className={`inline-flex items-center rounded-[4px] border px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide ${TONE_CLASSES[tone] || TONE_CLASSES.neutral} ${className}`}
    >
      {children}
    </span>
  );
}
