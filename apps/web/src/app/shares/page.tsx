import { Suspense } from "react";
import { ShareList } from "@/components/shares/ShareList";

export default function SharesPage() {
  return (
    <Suspense fallback={null}>
      <ShareList />
    </Suspense>
  );
}
