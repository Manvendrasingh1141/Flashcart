import { Link } from "react-router-dom";

/**
 * Calm light-editorial authentication wrapper with clean return navigation.
 */
export function AuthLayout({ title, subtitle, children, footer }) {
  return (
    <div className="flex min-h-screen flex-col bg-[#F8F8F7]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[6px] focus:bg-[#171717] focus:px-3 focus:py-2 focus:text-[13px] focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>
      <header className="border-b border-[#E5E5E3] bg-white">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <Link to="/" className="text-[18px] font-semibold tracking-tight text-[#171717]">
            FlashCart
          </Link>
          <Link
            to="/"
            className="text-[13px] font-medium text-[#525252] transition-colors hover:text-[#171717]"
          >
            Back to store
          </Link>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex flex-1 items-center justify-center px-4 py-12 focus:outline-none">
        <div className="w-full max-w-[420px]">
          <div className="rounded-[8px] border border-[#E5E5E3] bg-white p-6 sm:p-8">
            <div className="mb-6">
              <h1 className="text-[22px] font-semibold tracking-tight text-[#171717]">{title}</h1>
              {subtitle && <p className="mt-1.5 text-[14px] text-[#525252]">{subtitle}</p>}
            </div>
            {children}
          </div>
          {footer && <div className="mt-5 text-center text-[13px] text-[#525252]">{footer}</div>}
        </div>
      </main>
    </div>
  );
}
