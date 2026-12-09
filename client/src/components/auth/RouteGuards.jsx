import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../../state/auth.context.jsx";
import { Skeleton } from "../ui/index.js";
import { ForbiddenPage } from "../../pages/auth/ForbiddenPage.jsx";

function SessionRestorePlaceholder() {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-md flex-col justify-center gap-3 px-4">
      <Skeleton className="h-5 w-32" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-3/4" />
    </div>
  );
}

/**
 * Protects customer routes; redirects unauthenticated visitors to /login preserving destination.
 */
export function ProtectedRoute() {
  const { isAuthenticated, isRestoring } = useAuth();
  const location = useLocation();

  if (isRestoring) {
    return <SessionRestorePlaceholder />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return <Outlet />;
}

/**
 * Protects admin shell routes; redirects unauthenticated users to /login and displays 403 for non-admins.
 * Note: Backend endpoints enforce authorizeAdmin independently regardless of client state.
 */
export function AdminRoute() {
  const { isAuthenticated, isAdmin, isRestoring } = useAuth();
  const location = useLocation();

  if (isRestoring) {
    return <SessionRestorePlaceholder />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (!isAdmin) {
    return <ForbiddenPage />;
  }

  return <Outlet />;
}

/**
 * Redirects already-signed-in users away from login/registration screens.
 */
export function GuestOnlyRoute() {
  const { isAuthenticated, isRestoring } = useAuth();
  const location = useLocation();

  if (isRestoring) {
    return <SessionRestorePlaceholder />;
  }

  if (isAuthenticated) {
    const target = location.state?.from?.pathname || "/";
    return <Navigate to={target} replace />;
  }

  return <Outlet />;
}
