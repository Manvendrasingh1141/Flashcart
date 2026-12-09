import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router-dom";
import { Menu, Search, ShoppingBag, User, X } from "lucide-react";
import { Button } from "../ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { useCart } from "../../state/cart.context.jsx";

function navLinkClass({ isActive }) {
  return `text-[14px] font-medium transition-colors ${
    isActive ? "text-[#171717]" : "text-[#525252] hover:text-[#171717]"
  }`;
}

export function StorefrontLayout() {
  const { user, isAuthenticated, isAdmin, isRestoring, logout } = useAuth();
  const { totalCount } = useCart();
  const navigate = useNavigate();
  const [quickSearch, setQuickSearch] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (!mobileMenuOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape") setMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileMenuOpen]);

  const handleQuickSearch = (e) => {
    e.preventDefault();
    const trimmed = quickSearch.trim();
    setMobileMenuOpen(false);
    if (trimmed) {
      navigate(`/products?search=${encodeURIComponent(trimmed)}`);
    } else {
      navigate("/products");
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-white text-[#171717]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[6px] focus:bg-[#171717] focus:px-3 focus:py-2 focus:text-[13px] focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>
      <header className="sticky top-0 z-30 border-b border-[#E5E5E3] bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-7">
            <Link to="/" className="text-[18px] font-semibold tracking-tight text-[#171717]">
              FlashCart
            </Link>

            <nav className="hidden items-center gap-6 md:flex">
              <NavLink to="/" end className={navLinkClass}>
                Home
              </NavLink>
              <NavLink to="/products" className={navLinkClass}>
                Catalog
              </NavLink>
              <NavLink to="/flash-sales" className={navLinkClass}>
                Flash Drops
              </NavLink>
              {isAuthenticated && (
                <NavLink to="/account/orders" className={navLinkClass}>
                  Orders
                </NavLink>
              )}
              {isAdmin && (
                <NavLink
                  to="/admin"
                  className={({ isActive }) =>
                    `text-[14px] font-medium transition-colors ${
                      isActive ? "text-[#9A3412]" : "text-[#C2410C] hover:text-[#9A3412]"
                    }`
                  }
                >
                  Admin
                </NavLink>
              )}
            </nav>
          </div>

          <form
            onSubmit={handleQuickSearch}
            className="hidden max-w-xs flex-1 items-center md:flex"
            role="search"
          >
            <div className="relative w-full">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#737373]"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search products"
                placeholder="Search products or SKU..."
                value={quickSearch}
                onChange={(e) => setQuickSearch(e.target.value)}
                className="h-9 w-full rounded-[6px] border border-[#E5E5E3] bg-[#F8F8F7] pr-3 pl-9 text-[13px] text-[#171717] placeholder:text-[#737373] transition-colors focus:border-[#171717] focus:bg-white focus:outline-none"
              />
            </div>
          </form>

          <div className="hidden items-center gap-2.5 md:flex">
            <Link
              to="/cart"
              className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[#E5E5E3] px-3 text-[13px] font-medium text-[#171717] transition-colors hover:bg-[#F8F8F7]"
            >
              <ShoppingBag className="h-3.5 w-3.5 text-[#525252]" aria-hidden="true" />
              <span>Bag</span>
              <span className="tabular-nums rounded-[4px] bg-[#F1F1EF] px-1.5 py-0.5 text-[11px] font-semibold text-[#171717]">
                {totalCount}
              </span>
            </Link>
            {isRestoring ? (
              <span className="text-[13px] text-[#737373]">Checking session...</span>
            ) : isAuthenticated ? (
              <>
                <Link
                  to="/account"
                  className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[#E5E5E3] px-3 text-[13px] font-medium text-[#171717] transition-colors hover:bg-[#F8F8F7]"
                >
                  <User className="h-3.5 w-3.5 text-[#525252]" aria-hidden="true" />
                  <span className="max-w-[140px] truncate">{user?.full_name || user?.email}</span>
                </Link>
                <Button variant="secondary" size="sm" onClick={logout}>
                  Sign out
                </Button>
              </>
            ) : (
              <>
                <Link to="/login">
                  <Button variant="secondary" size="sm">
                    Sign in
                  </Button>
                </Link>
                <Link to="/register">
                  <Button variant="primary" size="sm">
                    Create account
                  </Button>
                </Link>
              </>
            )}
          </div>

          <button
            type="button"
            aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="inline-flex h-11 w-11 items-center justify-center rounded-[6px] border border-[#E5E5E3] text-[#171717] md:hidden"
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>

        {mobileMenuOpen && (
          <div className="border-t border-[#E5E5E3] bg-white px-4 py-4 md:hidden">
            <form onSubmit={handleQuickSearch} className="mb-4" role="search">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#737373]"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  aria-label="Search products"
                  placeholder="Search products or SKU..."
                  value={quickSearch}
                  onChange={(e) => setQuickSearch(e.target.value)}
                  className="h-10 w-full rounded-[6px] border border-[#E5E5E3] bg-[#F8F8F7] pr-3 pl-9 text-[14px] text-[#171717] focus:border-[#171717] focus:bg-white focus:outline-none"
                />
              </div>
            </form>

            <nav className="flex flex-col gap-2 text-[14px]">
              <Link
                to="/"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-[6px] px-2 py-2 font-medium text-[#171717] hover:bg-[#F8F8F7]"
              >
                Home
              </Link>
              <Link
                to="/products"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-[6px] px-2 py-2 font-medium text-[#171717] hover:bg-[#F8F8F7]"
              >
                Catalog
              </Link>
              <Link
                to="/flash-sales"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-[6px] px-2 py-2 font-medium text-[#171717] hover:bg-[#F8F8F7]"
              >
                Flash Drops
              </Link>
              <Link
                to="/cart"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-[6px] px-2 py-2 font-medium text-[#171717] hover:bg-[#F8F8F7]"
              >
                Bag ({totalCount})
              </Link>
              {isAuthenticated && (
                <Link
                  to="/account/orders"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-[6px] px-2 py-2 font-medium text-[#171717] hover:bg-[#F8F8F7]"
                >
                  Order History
                </Link>
              )}
              {isAdmin && (
                <Link
                  to="/admin"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-[6px] px-2 py-2 font-medium text-[#C2410C] hover:bg-[#FFF7ED]"
                >
                  Admin Console
                </Link>
              )}
            </nav>

            <div className="mt-4 flex flex-col gap-2 border-t border-[#E5E5E3] pt-4">
              {isAuthenticated ? (
                <>
                  <Link
                    to="/account"
                    onClick={() => setMobileMenuOpen(false)}
                    className="rounded-[6px] border border-[#E5E5E3] px-3 py-2.5 text-center text-[14px] font-medium text-[#171717]"
                  >
                    Account ({user?.full_name || user?.email})
                  </Link>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      logout();
                    }}
                  >
                    Sign out
                  </Button>
                </>
              ) : (
                <>
                  <Link to="/login" onClick={() => setMobileMenuOpen(false)}>
                    <Button variant="secondary" className="w-full">
                      Sign in
                    </Button>
                  </Link>
                  <Link to="/register" onClick={() => setMobileMenuOpen(false)}>
                    <Button variant="primary" className="w-full">
                      Create account
                    </Button>
                  </Link>
                </>
              )}
            </div>
          </div>
        )}
      </header>

      <div id="main-content" tabIndex={-1} className="flex-1 focus:outline-none">
        <Outlet />
      </div>

      <footer className="border-t border-[#E5E5E3] bg-[#F8F8F7]">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-4 px-4 py-8 text-[13px] text-[#525252] sm:flex-row sm:items-center sm:px-6 lg:px-8">
          <div>
            <span className="font-semibold text-[#171717]">FlashCart</span>
            <span className="ml-2 text-[#737373]">
              Transactional catalog & timed flash-drop storefront.
            </span>
          </div>
          <div className="flex flex-wrap gap-5">
            <Link to="/products" className="hover:text-[#171717]">
              All Products
            </Link>
            <Link to="/flash-sales" className="hover:text-[#171717]">
              Flash Drops
            </Link>
            <Link to="/account" className="hover:text-[#171717]">
              Account
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
