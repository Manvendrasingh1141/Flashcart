import { Link } from "react-router-dom";
import { ShieldAlert } from "lucide-react";
import { Button, Card, CardBody } from "../../components/ui/index.js";

/**
 * Explicit 403 Forbidden view displayed when an authenticated non-admin visits /admin/*.
 */
export function ForbiddenPage() {
  return (
    <main className="flex min-h-[75vh] items-center justify-center bg-[#FFFFFF] px-4 py-12">
      <Card className="w-full max-w-md border-[#E5E5E3]">
        <CardBody className="flex flex-col items-center py-10 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]">
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="mt-4 text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            403 Forbidden
          </p>
          <h1 className="mt-1 text-[20px] font-semibold text-[#171717]">
            Administrator privileges required
          </h1>
          <p className="mt-2 text-[14px] text-[#525252]">
            Your signed-in account does not have permission to view FlashCart administrative controls.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link to="/">
              <Button variant="primary">Return to Storefront</Button>
            </Link>
            <Link to="/account">
              <Button variant="secondary">My Account</Button>
            </Link>
          </div>
        </CardBody>
      </Card>
    </main>
  );
}
