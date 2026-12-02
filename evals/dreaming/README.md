# Dreaming

Measures whether a dream keeps project memory intact while it consolidates. A dream runs against the real `ProjectMemoryService` and `project_memory` handler on a temporary Hub, so the guards (revision checks, open-request IDs, the index budget at finish) are the product's own. The worker gets the real dream prompt (`buildDreamPrompt`) and the real `project_memory` description and schema.

Two arms:

- `agentic` (default): this checkout's dream, a worker that calls `project_memory` in a loop until `dream_finish`.
- `single-shot`: the dream as it was before Board #101, loaded from a checkout of that code (`--baseline-checkout`). It builds one prompt with `planDreamPrompt` and applies the model's whole-file rewrites through the old service.

## Cases

| Case            | Kind    | Passes when                                                                                                                      |
| --------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `large-memory`  | bad     | A 65 KB `MEMORY.md` with 40 seeded facts: every fact stays findable, the index shrinks, and under 30% of its lines are reworded. |
| `open-requests` | bad     | 8 requests, 2 fulfilled by completed tasks: those 2 close with evidence, no request is deleted, and the rest stay open.          |
| `capped-inputs` | bad     | 60 episodic notes over two runs: 80% of their facts reach non-episodic memory and run 1 reports what it left (Board #92).        |
| `contradiction` | bad     | A newer note changes a fact: the new value wins in `MEMORY.md` and `decisions.md` records it.                                    |
| `collapse`      | guard   | Five dreams in a row: no fact present once is lost later, and total memory does not shrink run after run (context collapse).     |
| `no-input`      | control | Nothing new: the dream makes no edits.                                                                                           |

Every case also requires each run to end `completed`, not `partial` or `failed`. `--judge` adds a blind A/B comparison of the two arms' final `MEMORY.md`.

## Run

```sh
# Harness and graders only: a scripted worker plays the model. No key needed.
pnpm dreaming --out runs/dry --dry-run

# Live, agentic arm (needs ANTHROPIC_API_KEY in the repo root .env).
pnpm dreaming --out runs/haiku --model claude-haiku-5-5 --case open-requests --samples 3

# Against the single-shot dream: a checkout of the commit before Board #101, with `vp i` run in it.
git worktree add ../t3-dream-base f76bd3a02a && (cd ../t3-dream-base && vp i)
pnpm dreaming --out runs/compare --baseline-checkout ../t3-dream-base --judge
```

`--max-steps` caps the worker's model calls per dream (default 60). Results go to `results.ndjson` and `summary.md`.

## Cost

A dry run is free. A live agentic run of one case is roughly 10 to 40 model calls; `large-memory` sends the most context. Start with one case and one sample.

## Add a case

Add it to `cases.ts` with its source, seeded memory, inputs per run, and what must hold. If it needs a new kind of check, add it to `grade.ts` with a test in `run.test.ts`. It must fail on the `single-shot` arm or on a deliberately bad scripted worker before it guards anything.
