import { useEffect, useState } from "react";
import { Link, NavLink, Outlet } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  LayoutDashboard,
  Menu,
  Package,
  ShoppingCart,
  X,
  Zap,
} from "lucide-react";
import { adminApi } from "../../api/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { ForbiddenPage } from "../../pages/auth/ForbiddenPage.jsx";
import { Button } from "../ui/index.js";

const NAV_ITEMS = [
  { to: "/admin", label: "Overview", icon: LayoutDashboard, end: true },
  { to: "/admin/products", label: "Products", icon: Package, end: false },
  { to: "/admin/flash-sales", label: "Flash Sales", icon: Zap, end: false },
  { to: "/admin/orders", label: "Orders", icon: ShoppingCart, end: false },
];

function sidebarLinkClass({ isActive }) {
  return `flex items-center gap-2.5 rounded-[6px] px-3 py-2 text-[13px] font-medium transition-colors ${
    isActive
      ? "bg-white text-[#171717] border border-[#E5E5E3]"
      : "text-[#525252] hover:bg-white/70 hover:text-[#171717] border border-transparent"
  }`;
}

/**
 * Separate protected Admin Console layout that also checks server authorization cleanly.
 */
export function AdminLayout() {
  const { user, logout } = useAuth();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    if (!mobileNavOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  // Server-authoritative authorization probe against GET /api/v1/admin/overview
  const authProbeQuery = useQuery({
    queryKey: ["admin", "auth-probe"],
    queryFn: ({ signal }) => adminApi.getOverview({ signal }),
    retry: false,
  });

  if (authProbeQuery.isError && authProbeQuery.error?.status === 403) {
    return <ForbiddenPage />;
  }

  return (
    <div className="flex min-h-screen flex-col bg-white text-[#171717] lg:flex-row">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[6px] focus:bg-[#171717] focus:px-3 focus:py-2 focus:text-[13px] focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>
      {/* Desktop Sidebar */}
      <aside className="hidden w-[240px] shrink-0 flex-col justify-between border-r border-[#E5E5E3] bg-[#F8F8F7] p-4 lg:flex">
        <div>
          <div className="mb-6 px-2">
            <Link to="/admin" className="text-[17px] font-semibold tracking-tight text-[#171717]">
              FlashCart Admin
            </Link>
            <p className="mt-0.5 truncate text-[12px] text-[#737373]">{user?.email}</p>
          </div>

          <nav aria-label="Admin navigation" className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink key={item.to} to={item.to} end={item.end} className={sidebarLinkClass}>
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </NavLink>
              );
            })}
          </nav>
        </div>

        <div className="space-y-2 border-t border-[#E5E5E3] pt-4">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-[6px] px-3 py-2 text-[13px] font-medium text-[#525252] hover:bg-white hover:text-[#171717]"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to Storefront
          </Link>
          <Button variant="secondary" size="sm" className="w-full" onClick={logout}>
            Sign out
          </Button>
        </div>
      </aside>

      {/* Mobile Header */}
      <header className="border-b border-[#E5E5E3] bg-[#F8F8F7] px-4 py-3 lg:hidden">
        <div className="flex items-center justify-between">
          <Link to="/admin" className="text-[16px] font-semibold text-[#171717]">
            FlashCart Admin
          </Link>
          <button
            type="button"
            aria-label={mobileNavOpen ? "Close admin menu" : "Open admin menu"}
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((v) => !v)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-[6px] border border-[#E5E5E3] bg-white"
          >
            {mobileNavOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>

        {mobileNavOpen && (
          <nav className="mt-3 space-y-1 border-t border-[#E5E5E3] pt-3">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={() => setMobileNavOpen(false)}
                  className={sidebarLinkClass}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </NavLink>
              );
            })}
            <Link
              to="/"
              className="flex items-center gap-2 rounded-[6px] px-3 py-2 text-[13px] text-[#525252]"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Storefront
            </Link>
          </nav>
        )}
      </header>

      <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 px-4 py-8 focus:outline-none sm:px-8">
        <Outlet />
      </main>
    </div>
  );
}
