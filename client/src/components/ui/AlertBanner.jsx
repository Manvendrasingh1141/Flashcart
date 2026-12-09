import { AlertCircle, CheckCircle2, Info, AlertTriangle } from "lucide-react";

const TONE_MAP = {
  info: {
    container: "bg-[#F8F8F7] border-[#E5E5E3] text-[#171717]",
    Icon: Info,
    iconColor: "text-[#525252]",
  },
  success: {
    container: "bg-[#F0FDF4] border-[#BBF7D0] text-[#15803D]",
    Icon: CheckCircle2,
    iconColor: "text-[#15803D]",
  },
  warning: {
    container: "bg-[#FFFBEB] border-[#FDE68A] text-[#B45309]",
    Icon: AlertTriangle,
    iconColor: "text-[#B45309]",
  },
  danger: {
    container: "bg-[#FEF2F2] border-[#FECACA] text-[#B91C1C]",
    Icon: AlertCircle,
    iconColor: "text-[#B91C1C]",
  },
};

/**
 * Structured inline alert banner with optional recovery action.
 */
export function AlertBanner({ tone = "info", title, children, action, className = "" }) {
  const config = TONE_MAP[tone] || TONE_MAP.info;
  const Icon = config.Icon;

  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`flex items-start justify-between gap-3 rounded-[8px] border px-4 py-3 text-[13px] ${config.container} ${className}`}
    >
      <div className="flex items-start gap-2.5">
        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${config.iconColor}`} aria-hidden="true" />
        <div className="space-y-0.5">
          {title && <p className="font-medium">{title}</p>}
          {children && <div className="opacity-90">{children}</div>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
