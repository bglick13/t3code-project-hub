import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_PATH } from "@t3tools/shared/artifactFrame";
import { expect, it } from "vite-plus/test";

import { ARTIFACT_FRAME_ROUTE_HEADERS, config } from "../vercel";

it("serves the Artifact Studio shell with the shared frame headers", () => {
  expect(ARTIFACT_FRAME_ROUTE_HEADERS).toEqual(ARTIFACT_FRAME_HEADERS);
  expect(config.routes?.[0]).toMatchObject({ src: ARTIFACT_FRAME_PATH });
});
