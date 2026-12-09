import { NavLink, Outlet } from "react-router-dom";
import { Package, User } from "lucide-react";

function tabClass({ isActive }) {
  return `inline-flex items-center gap-2 border-b-2 pb-3 text-[14px] font-medium transition-colors ${
    isActive
      ? "border-[#171717] text-[#171717]"
      : "border-transparent text-[#525252] hover:text-[#171717]"
  }`;
}

export function AccountLayout() {
  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
      <nav aria-label="Customer account sections" className="mb-8 flex gap-6 border-b border-[#E5E5E3]">
        <NavLink to="/account" end className={tabClass}>
          <User className="h-4 w-4" aria-hidden="true" />
          Profile & Security
        </NavLink>
        <NavLink to="/account/orders" className={tabClass}>
          <Package className="h-4 w-4" aria-hidden="true" />
          Order History
        </NavLink>
      </nav>
      <Outlet />
    </main>
  );
}
