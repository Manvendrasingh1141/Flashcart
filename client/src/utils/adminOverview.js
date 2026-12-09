/**
 * Sum integer counts from a PostgreSQL status->count dictionary safely.
 */
export function sumStatusCounts(statusMap = {}) {
  return Object.values(statusMap || {}).reduce(
    (sum, val) => sum + (Number.isFinite(Number(val)) ? Number(val) : 0),
    0
  );
}

/**
 * Normalize paid revenue entries from /api/v1/admin/overview with clean fallback.
 */
export function normalizePaidRevenueRows(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return [{ currency: "INR", gross_revenue: "0.00", paid_count: 0 }];
  }
  return rows;
}
