import { describe, expect, it } from "vite-plus/test";

import { filterAvailableSettingsSearchItems, searchSettings } from "./settingsSearch";

describe("searchSettings", () => {
  it("finds Agent feedback by B3 Project Hub and mode keywords when supported", () => {
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      localEnvironmentDisabled: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasAgentFeedbackEnvironment: true,
    });
    for (const query of ["feedback", "bug", "b3", "automatic", "when i ask"]) {
      expect(
        searchSettings(query, items).map((item) => item.id),
        query,
      ).toContain("agent-feedback");
    }
  });
});
