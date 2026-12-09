import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AdminRoute, GuestOnlyRoute, ProtectedRoute } from "./components/auth/RouteGuards.jsx";
import { StorefrontLayout } from "./components/layout/StorefrontLayout.jsx";
import { AccountLayout } from "./components/layout/AccountLayout.jsx";
import { Skeleton } from "./components/ui/index.js";
import { HomePage } from "./pages/public/HomePage.jsx";
import { ProductsPage } from "./pages/public/ProductsPage.jsx";

// Lazy-loaded secondary storefront, checkout, customer account, and admin routes
const LoginPage = lazy(() =>
  import("./pages/auth/LoginPage.jsx").then((m) => ({ default: m.LoginPage }))
);
const RegisterPage = lazy(() =>
  import("./pages/auth/RegisterPage.jsx").then((m) => ({ default: m.RegisterPage }))
);
const VerifyEmailPage = lazy(() =>
  import("./pages/auth/VerifyEmailPage.jsx").then((m) => ({ default: m.VerifyEmailPage }))
);
const ForgotPasswordPage = lazy(() =>
  import("./pages/auth/ForgotPasswordPage.jsx").then((m) => ({ default: m.ForgotPasswordPage }))
);
const GoogleCallbackPage = lazy(() =>
  import("./pages/auth/GoogleCallbackPage.jsx").then((m) => ({ default: m.GoogleCallbackPage }))
);
const ProductDetailPage = lazy(() =>
  import("./pages/public/ProductDetailPage.jsx").then((m) => ({ default: m.ProductDetailPage }))
);
const FlashSalesPage = lazy(() =>
  import("./pages/public/FlashSalesPage.jsx").then((m) => ({ default: m.FlashSalesPage }))
);
const FlashSaleDetailPage = lazy(() =>
  import("./pages/public/FlashSaleDetailPage.jsx").then((m) => ({ default: m.FlashSaleDetailPage }))
);
const CartPage = lazy(() =>
  import("./pages/public/CartPage.jsx").then((m) => ({ default: m.CartPage }))
);
const CheckoutPage = lazy(() =>
  import("./pages/customer/CheckoutPage.jsx").then((m) => ({ default: m.CheckoutPage }))
);
const PaymentPage = lazy(() =>
  import("./pages/customer/PaymentPage.jsx").then((m) => ({ default: m.PaymentPage }))
);
const ProfilePage = lazy(() =>
  import("./pages/customer/ProfilePage.jsx").then((m) => ({ default: m.ProfilePage }))
);
const OrdersHistoryPage = lazy(() =>
  import("./pages/customer/OrdersHistoryPage.jsx").then((m) => ({ default: m.OrdersHistoryPage }))
);
const OrderDetailPage = lazy(() =>
  import("./pages/customer/OrderDetailPage.jsx").then((m) => ({ default: m.OrderDetailPage }))
);

const AdminLayout = lazy(() =>
  import("./components/layout/AdminLayout.jsx").then((m) => ({ default: m.AdminLayout }))
);
const AdminDashboardPage = lazy(() =>
  import("./pages/admin/AdminDashboardPage.jsx").then((m) => ({ default: m.AdminDashboardPage }))
);
const AdminProductsPage = lazy(() =>
  import("./pages/admin/AdminProductsPage.jsx").then((m) => ({ default: m.AdminProductsPage }))
);
const AdminFlashSalesPage = lazy(() =>
  import("./pages/admin/AdminFlashSalesPage.jsx").then((m) => ({ default: m.AdminFlashSalesPage }))
);
const AdminFlashSaleDetailPage = lazy(() =>
  import("./pages/admin/AdminFlashSaleDetailPage.jsx").then((m) => ({
    default: m.AdminFlashSaleDetailPage,
  }))
);
const AdminOrdersPage = lazy(() =>
  import("./pages/admin/AdminOrdersPage.jsx").then((m) => ({ default: m.AdminOrdersPage }))
);

function RouteSuspenseFallback() {
  return (
    <div className="mx-auto max-w-6xl space-y-4 px-4 py-10 sm:px-6">
      <Skeleton className="h-7 w-48" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

export default function App() {
  return (
    <Suspense fallback={<RouteSuspenseFallback />}>
      <Routes>
        <Route element={<GuestOnlyRoute />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        </Route>

        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/auth/google/callback" element={<GoogleCallbackPage />} />

        <Route element={<StorefrontLayout />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/products" element={<ProductsPage />} />
          <Route path="/products/:productId" element={<ProductDetailPage />} />
          <Route path="/flash-sales" element={<FlashSalesPage />} />
          <Route path="/flash-sales/:id" element={<FlashSaleDetailPage />} />
          <Route path="/cart" element={<CartPage />} />

          <Route element={<ProtectedRoute />}>
            <Route path="/checkout" element={<CheckoutPage />} />
            <Route path="/payment/:orderId" element={<PaymentPage />} />
            <Route path="/account" element={<AccountLayout />}>
              <Route index element={<ProfilePage />} />
              <Route path="orders" element={<OrdersHistoryPage />} />
              <Route path="orders/:orderId" element={<OrderDetailPage />} />
            </Route>
          </Route>
        </Route>

        {/* Protected Separate Admin Console Layout (code-split) */}
        <Route element={<AdminRoute />}>
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<AdminDashboardPage />} />
            <Route path="products" element={<AdminProductsPage />} />
            <Route path="flash-sales" element={<AdminFlashSalesPage />} />
            <Route path="flash-sales/:id" element={<AdminFlashSaleDetailPage />} />
            <Route path="orders" element={<AdminOrdersPage />} />
          </Route>
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
