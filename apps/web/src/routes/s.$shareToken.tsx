import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { Spinner } from "../components/ui/spinner";

const LazySharedArtifactPage = lazy(() => import("../components/projectHub/SharedArtifactPage"));

export const Route = createFileRoute("/s/$shareToken")({
  component: SharedArtifactRoute,
});

function SharedArtifactRoute() {
  const { shareToken } = Route.useParams();
  return (
    <Suspense
      fallback={
        <div className="flex h-dvh max-h-full items-center justify-center">
          <Spinner size="sm" />
        </div>
      }
    >
      <LazySharedArtifactPage shareToken={shareToken} />
    </Suspense>
  );
}
