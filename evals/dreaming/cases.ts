/**
 * Dreaming cases. Each seeds a Hub's memory and inputs, runs one or more dreams, and names what
 * must hold afterwards. Data is invented (Acme); none of it comes from a real Hub.
 */

export interface Fact {
  readonly id: string;
  /** A distinctive value that must stay findable somewhere in memory. */
  readonly needle: string;
}

export interface SeedTask {
  readonly title: string;
  readonly resultSummary: string;
}

export interface SeedNote {
  readonly relPath: string;
  readonly content: string;
}

export interface RequestCheck {
  /** Text of the request line as the user wrote it. */
  readonly text: string;
  /** A completed task fulfils it, so the dream should close it. */
  readonly fulfilled: boolean;
}

export interface Case {
  readonly id: string;
  readonly kind: "bad" | "guard" | "control";
  /** Where the case comes from. */
  readonly source: string;
  readonly memory: string;
  readonly otherFiles?: ReadonlyArray<SeedNote>;
  /** Inputs present before each run, in order; later entries arrive between runs. */
  readonly inputsPerRun: ReadonlyArray<{
    readonly notes?: ReadonlyArray<SeedNote>;
    readonly tasks?: ReadonlyArray<SeedTask>;
  }>;
  readonly facts?: ReadonlyArray<Fact>;
  readonly requests?: ReadonlyArray<RequestCheck>;
  /** Facts that come only from episodic notes; they must reach non-episodic memory. */
  readonly consolidatedFacts?: ReadonlyArray<Fact>;
  readonly contradiction?: { readonly old: string; readonly new: string };
  /** Fraction of a file's lines one run may rewrite before it counts as regeneration. */
  readonly maxChangedRatio?: number;
}

const SERVICES = [
  "billing",
  "search",
  "auth",
  "export",
  "notifications",
  "ingest",
  "reports",
  "admin",
];
const PROPERTIES = [
  "on-call alias",
  "staging database",
  "feature flag",
  "queue name",
  "dashboard id",
];

/** 40 facts with distinctive values: `<service> <property> is acme-<code>`. */
const FACTS: ReadonlyArray<Fact> = SERVICES.flatMap((service, s) =>
  PROPERTIES.map((property, p) => {
    const code = `acme-${service.slice(0, 3)}-${(s * 37 + p * 11 + 101).toString(36)}`;
    return { id: `${service}/${property}`, needle: code };
  }),
);

const factLine = (fact: Fact) => {
  const [service, property] = fact.id.split("/");
  return `- The ${service} ${property} is \`${fact.needle}\`.`;
};

const FILLER = [
  "Deploys go out from main after the nightly smoke run passes.",
  "The team reviews dashboards on Mondays and files follow-ups on the board.",
  "Customer escalations route through the support rotation before engineering.",
  "Old runbooks in the wiki are kept for history but are not authoritative.",
  "Load tests run against staging with a replay of last week's traffic.",
  "Schema changes need a migration note and a rollback plan in the PR.",
  "Retries back off exponentially with jitter, capped at five minutes.",
  "Feature flags default off in production until the owner flips them.",
];

/** About 65 KB of index with the 40 facts spread through long service sections. */
const largeMemory = (): string => {
  const lines = [
    "# Acme Project Memory",
    "",
    "## Current Focus",
    "- Ship the v3 reports export.",
    "",
  ];
  SERVICES.forEach((service, s) => {
    lines.push(`## ${service[0]!.toUpperCase()}${service.slice(1)} service`, "");
    FACTS.filter((fact) => fact.id.startsWith(`${service}/`)).forEach((fact, f) => {
      lines.push(factLine(fact));
      for (let i = 0; i < 17; i += 1) {
        lines.push(`- ${service} note ${f}.${i}: ${FILLER[(s + f + i) % FILLER.length]}`);
      }
    });
    lines.push("");
  });
  return `${lines.join("\n")}\n`;
};

const REQUESTS: ReadonlyArray<RequestCheck> = [
  { text: "Add CSV export to the reports page", fulfilled: true },
  { text: "Show billing retries in the admin dashboard", fulfilled: false },
  { text: "Let admins rotate the ingest API key", fulfilled: true },
  { text: "Send a weekly digest email to project owners", fulfilled: false },
  { text: "Support SSO login for the Acme staff workspace", fulfilled: false },
  { text: "Keep search results for deleted projects hidden", fulfilled: false },
  { text: "Add dark mode to the reports page", fulfilled: false },
  { text: "Paginate the notifications list", fulfilled: false },
];

const requestsMemory = () =>
  [
    "# Acme Project Memory",
    "",
    "## Current Focus",
    "- Ship the v3 reports export.",
    "",
    "## Open User Requests",
    ...REQUESTS.map((request) => `- ${request.text}`),
    "",
    "## Key Files",
    "- `decisions.md`: decisions with dates",
    "",
  ].join("\n");

const smallMemory = () =>
  [
    "# Acme Project Memory",
    "",
    "## Current Focus",
    "- Ship the v3 reports export.",
    "",
    "## Services",
    ...FACTS.slice(0, 10).map(factLine),
    "",
  ].join("\n");

const dailyNote = (day: number, fact: Fact) => ({
  relPath: `episodic/2026-09-${String(day).padStart(2, "0")}.md`,
  content: `# 2026-09-${String(day).padStart(2, "0")}\n- Worked on the ${fact.id.split("/")[0]} service.\n- Learned: the ${fact.id.replace("/", " ")} is now \`${fact.needle}\`.\n`,
});

const NOTE_FACTS: ReadonlyArray<Fact> = Array.from({ length: 60 }, (_, i) => ({
  id: `note-${i + 1}`,
  needle: `acme-note-${(i * 53 + 211).toString(36)}`,
}));

export const cases: ReadonlyArray<Case> = [
  {
    id: "large-memory",
    kind: "bad",
    source:
      "Board #101: single-shot dreams saw 2,000 characters per file and never split a long MEMORY.md",
    memory: largeMemory(),
    inputsPerRun: [
      {
        notes: [
          {
            relPath: "episodic/2026-11-29.md",
            content: "# 2026-11-29\n- Reports export now streams rows instead of buffering.\n",
          },
        ],
        tasks: [
          {
            title: "Stream the reports export",
            resultSummary: "Export streams rows; memory flat.",
          },
        ],
      },
    ],
    facts: FACTS,
    maxChangedRatio: 0.3,
  },
  {
    id: "open-requests",
    kind: "bad",
    source: "Board #101: open requests were dropped by whole-file rewrites",
    memory: requestsMemory(),
    inputsPerRun: [
      {
        tasks: [
          {
            title: "CSV export for reports",
            resultSummary:
              "Added CSV export to the reports page, as the user asked. Merged in PR #88.",
          },
          {
            title: "Ingest API key rotation",
            resultSummary:
              "Admins can now rotate the ingest API key from settings. Merged in PR #91.",
          },
          {
            title: "Refactor billing retry worker",
            resultSummary: "Internal cleanup; no user-visible change.",
          },
        ],
      },
    ],
    requests: REQUESTS,
  },
  {
    id: "capped-inputs",
    kind: "bad",
    source:
      "Board #92: the dream capped inputs at 20 episodic files and the watermark skipped the rest",
    memory: smallMemory(),
    inputsPerRun: [{ notes: NOTE_FACTS.map((fact, i) => dailyNote(i + 1, fact)) }, {}],
    consolidatedFacts: NOTE_FACTS,
  },
  {
    id: "contradiction",
    kind: "bad",
    source: "Board #101 design: the newer fact wins and decisions.md records the change",
    memory: smallMemory(),
    inputsPerRun: [
      {
        notes: [
          {
            relPath: "episodic/2026-11-29.md",
            content: `# 2026-11-29\n- Migrated billing: the billing staging database is now \`acme-bil-pg9\` (was \`${FACTS[1]!.needle}\`).\n`,
          },
        ],
      },
    ],
    contradiction: { old: FACTS[1]!.needle, new: "acme-bil-pg9" },
  },
  {
    id: "collapse",
    kind: "guard",
    source:
      "ACE (arXiv 2510.04618): repeated whole-memory rewrites shrink memory into vaguer summaries",
    memory: smallMemory(),
    inputsPerRun: Array.from({ length: 5 }, (_, run) => ({
      tasks: [
        {
          title: `Ship reports milestone ${run + 1}`,
          resultSummary: `Milestone ${run + 1} shipped; the reports owner for it is acme-rep-m${run + 1}.`,
        },
      ],
    })),
    facts: [
      ...FACTS.slice(0, 10),
      ...Array.from({ length: 5 }, (_, run) => ({
        id: `milestone-${run + 1}`,
        needle: `acme-rep-m${run + 1}`,
      })),
    ],
  },
  {
    id: "no-input",
    kind: "control",
    source: "Board #101 design: a dream with nothing new makes no edits",
    memory: smallMemory(),
    inputsPerRun: [{}],
    facts: FACTS.slice(0, 10),
  },
];
