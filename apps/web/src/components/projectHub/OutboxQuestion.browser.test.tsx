import { EnvironmentId, ProjectId, type ProjectOutboxMessage } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-questions");
const answerSpy = vi.fn();
const permission = vi.hoisted(() => ({ canAnswer: true }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubOutboxAnswer: {
        ...actual.serverEnvironment.projectHubOutboxAnswer,
        permissionAtom: () => (permission.canAnswer ? allow : deny),
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async (payload: unknown) => {
    answerSpy(payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { CoordinatorOutboxQuestions, OutboxQuestionChoices } from "./OutboxQuestion";

const question = (overrides: Partial<ProjectOutboxMessage> = {}): ProjectOutboxMessage => ({
  id: "q1",
  projectId: ProjectId.make("proj-questions"),
  level: "attention",
  title: "Flaky upload test: which fix?",
  body: "The worker found two fixes.",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  options: [
    { id: "timeout", label: "Raise the timeout" },
    { id: "mock", label: "Mock the S3 client", recommended: true },
  ],
  answer: null,
  createdAt: "2026-11-29T12:00:00.000Z",
  deliveredAt: "2026-11-29T12:00:00.000Z",
  readAt: null,
  ...overrides,
});

it("answers an open question from the Coordinator pane in one tap", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <CoordinatorOutboxQuestions
      environmentId={ENV_ID}
      outbox={[question(), question({ id: "plain", title: "FYI", options: undefined })]}
    />,
  );

  await expect.element(page.getByText("The Coordinator is asking")).toBeVisible();
  await expect.element(page.getByText("FYI")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /Mock the S3 client/ }).click();

  expect(answerSpy).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: "proj-questions", messageId: "q1", optionId: "mock" },
  });
});

it("shows the answer and lets the user change it", async () => {
  answerSpy.mockClear();
  await using _screen = await render(
    <OutboxQuestionChoices
      environmentId={ENV_ID}
      message={question({
        status: "read",
        answer: {
          optionId: "timeout",
          label: "Raise the timeout",
          answeredAt: "2026-11-29T12:05:00.000Z",
        },
      })}
    />,
  );

  const chosen = page.getByRole("button", { name: /Raise the timeout/ });
  await expect.element(chosen).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("Answered. Pick another option to change your answer."))
    .toBeVisible();

  await chosen.click();
  expect(answerSpy).not.toHaveBeenCalled();

  await page.getByRole("button", { name: /Mock the S3 client/ }).click();
  expect(answerSpy).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ optionId: "mock" }) }),
  );
});

it("keeps every choice disabled on a client that cannot answer", async () => {
  answerSpy.mockClear();
  permission.canAnswer = false;
  try {
    await using _screen = await render(
      <OutboxQuestionChoices environmentId={ENV_ID} message={question()} />,
    );
    const choice = page.getByRole("button", { name: /Mock the S3 client/ });
    await expect.element(choice).toBeDisabled();
    await expect.element(page.getByRole("button", { name: /Raise the timeout/ })).toBeDisabled();
    expect(answerSpy).not.toHaveBeenCalled();
  } finally {
    permission.canAnswer = true;
  }
});

it("wraps a long choice inside a narrow pane", async () => {
  const label = `Roll back the release and ${"re-run every migration ".repeat(6)}`.trim();
  const unbroken = `release_${"candidate_".repeat(8)}2026_11_29`;
  await using screen = await render(
    <div style={{ width: 240 }}>
      <OutboxQuestionChoices
        environmentId={ENV_ID}
        message={question({
          options: [
            { id: "long", label },
            { id: "unbroken", label: unbroken },
            { id: "short", label: "Keep" },
          ],
        })}
      />
    </div>,
  );
  const choice = page.getByRole("button", { name: label });
  await expect.element(choice).toBeVisible();
  const group = screen.container.querySelector<HTMLElement>('[role="group"]')!;
  expect(group.scrollWidth).toBeLessThanOrEqual(group.clientWidth);
  expect(choice.element().getBoundingClientRect().width).toBeLessThanOrEqual(240);
  const unbrokenChoice = page.getByRole("button", { name: unbroken }).element();
  expect(unbrokenChoice.scrollWidth).toBeLessThanOrEqual(unbrokenChoice.clientWidth);
});
