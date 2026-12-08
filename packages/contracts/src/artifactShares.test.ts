import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  isBlockedConsumerWebmailDomain,
  normalizeShareGrant,
  parseShareGrantInput,
  scanArtifactContentForSecrets,
} from "./artifactShares.ts";
import { ProjectArtifactCommentAnchor } from "./projectHub.ts";

describe("artifactShares helpers", () => {
  it("blocks consumer webmail domains as domain wildcards while allowing exact emails", () => {
    for (const domain of [
      "gmail.com",
      "yahoo.com",
      "outlook.com",
      "icloud.com",
      "hotmail.com",
      "proton.me",
      "protonmail.com",
    ]) {
      expect(isBlockedConsumerWebmailDomain(domain)).toBe(true);
      expect(parseShareGrantInput(`@${domain}`, "viewer")).toEqual({
        ok: false,
        reason: "consumer_webmail_domain",
      });
      expect(parseShareGrantInput(`alice@${domain}`, "commenter")).toEqual({
        ok: true,
        grant: {
          grantType: "email",
          principal: `alice@${domain}`,
          role: "commenter",
        },
      });
    }
  });

  it("normalizes corporate domain and email grants", () => {
    expect(parseShareGrantInput(" @Acme.COM ", "commenter")).toEqual({
      ok: true,
      grant: {
        grantType: "domain",
        principal: "acme.com",
        role: "commenter",
      },
    });

    expect(
      normalizeShareGrant({
        grantType: "email",
        principal: "  Bob.Smith+dev@Example.ORG ",
        role: "viewer",
      }),
    ).toEqual({
      ok: true,
      grant: {
        grantType: "email",
        principal: "bob.smith+dev@example.org",
        role: "viewer",
      },
    });

    expect(parseShareGrantInput("not-an-email", "viewer")).toEqual({
      ok: false,
      reason: "invalid_format",
    });
  });

  it("detects high-confidence secrets with line numbers and redacted snippets", () => {
    const sample = [
      "Normal heading",
      "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
      "GH_TOKEN=ghp_1234567890abcdefghij1234567890",
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "-----BEGIN RSA PRIVATE KEY-----",
      "JWT=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "SLACK=xoxb-123456789012-abcdefghij",
    ].join("\n");

    const warnings = scanArtifactContentForSecrets(sample);
    expect(warnings.map((w) => [w.ruleId, w.line])).toEqual([
      ["aws_access_key", 2],
      ["github_token", 3],
      ["api_secret_key", 4],
      ["private_key", 5],
      ["jwt_token", 6],
      ["slack_token", 7],
    ]);
    // Full raw secret values must not appear in snippets.
    expect(warnings[0]?.snippet).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(warnings[1]?.snippet).not.toContain("ghp_1234567890abcdefghij1234567890");
    expect(warnings[2]?.snippet).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
  });

  it("validates text_range and document comment anchors cleanly", () => {
    const decodeAnchor = Schema.decodeUnknownSync(ProjectArtifactCommentAnchor);
    const docAnchor = decodeAnchor({
      id: "anchor-doc-1",
      projectId: "proj-1",
      artifactId: "art-1",
      artifactVersion: 1,
      rootPostId: "post-1",
      anchorKind: "document",
      quote: "",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 0,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    expect(docAnchor.anchorKind).toBe("document");

    expect(() =>
      decodeAnchor({
        id: "anchor-bad-range",
        projectId: "proj-1",
        artifactId: "art-1",
        artifactVersion: 1,
        rootPostId: "post-1",
        anchorKind: "text_range",
        quote: "",
        prefixContext: "",
        suffixContext: "",
        startOffset: 0,
        endOffset: 0,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      }),
    ).toThrow();
  });
});
