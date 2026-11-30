import { describe, expect, it } from "vite-plus/test";

import {
  isForkWorkflowPath,
  parseArrivedUpstreamWorkflows,
  planWorkflowLockdown,
} from "./workflow-lockdown.ts";

describe("workflow lockdown", () => {
  it("treats only hub-* workflow files as the fork's", () => {
    expect(isForkWorkflowPath(".github/workflows/hub-release.yml")).toBe(true);
    expect(isForkWorkflowPath(".github/workflows/hub-relay-deploy.yaml")).toBe(true);
    expect(isForkWorkflowPath(".github/workflows/release.yml")).toBe(false);
    expect(isForkWorkflowPath(".github/workflows/nested/hub-release.yml")).toBe(false);
  });

  it("disables enabled upstream workflows and leaves hub-* and GitHub's dynamic ones alone", () => {
    const plan = planWorkflowLockdown(
      [
        { id: "1", path: ".github/workflows/hub-release.yml", state: "active" },
        { id: "2", path: ".github/workflows/pr-vouch.yml", state: "active" },
        { id: "3", path: ".github/workflows/release.yml", state: "disabled_manually" },
        { id: "4", path: "dynamic/dependabot/dependabot-updates", state: "active" },
      ],
      [
        ".github/workflows/hub-release.yml",
        ".github/workflows/pr-vouch.yml",
        ".github/workflows/release.yml",
      ],
    );
    expect(plan.toDisable.map((workflow) => workflow.id)).toEqual(["2"]);
    expect(plan.unregistered).toEqual([]);
  });

  it("reports an upstream file GitHub has not registered yet instead of passing", () => {
    const plan = planWorkflowLockdown(
      [{ id: "1", path: ".github/workflows/hub-release.yml", state: "active" }],
      [".github/workflows/hub-release.yml", ".github/workflows/new-upstream.yml"],
    );
    expect(plan.toDisable).toEqual([]);
    expect(plan.unregistered).toEqual([".github/workflows/new-upstream.yml"]);
  });

  it("finds upstream workflows a rebase added or renamed in", () => {
    const nameStatus = [
      "A",
      ".github/workflows/new-upstream.yml",
      "M",
      ".github/workflows/ci.yml",
      "R100",
      ".github/workflows/old-name.yml",
      ".github/workflows/new-name.yml",
      "A",
      ".github/workflows/hub-extra.yml",
      "D",
      ".github/workflows/gone.yml",
      "",
    ].join("\0");
    expect(parseArrivedUpstreamWorkflows(nameStatus)).toEqual([
      ".github/workflows/new-upstream.yml",
      ".github/workflows/new-name.yml",
    ]);
  });
});
