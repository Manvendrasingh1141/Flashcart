import { Badge } from "../ui/index.js";
import { ORDER_STATUS_META } from "../../utils/payment.js";

/**
 * Consistent semantic badge for backend order statuses.
 */
export function OrderStatusBadge({ status, className = "" }) {
  const meta = ORDER_STATUS_META[status] || {
    tone: "neutral",
    label: status || "Unknown",
  };
  return (
    <Badge tone={meta.tone} className={className}>
      {meta.label}
    </Badge>
  );
}
