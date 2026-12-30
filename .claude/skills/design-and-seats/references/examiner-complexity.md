# Examiner difficulty

## 1. Review the work blind

Before reading outcomes, use only public inputs and rules. Identify what the recipient needs to do, what would go wrong under a plausible shortcut and which deliverable would reveal it. Then give the task its rung on the Examiner's own scale (`src/examiner/difficulty.ts`, 0 to 7) before you look at the rung that the Examiner gave it.

Check the estimate against `bun run wri reader aim --log <run>`, which reads what a session yielded and how its tasks scored, and against the Examiner's own `aim` in each `task.proposed` event. Inspect validity, code, qualitative decisions and repeat variation separately. A high rung cannot establish real room for improvement.

The Examiner hands in every task with an `aim`: its rung, and what it expects the plain agent to do. The host reads it. A new kind of work below rung 3 goes back before anything is checked or solved, and every later try is reported beside the forecast. `aim` is logged with `task.proposed`, outside the task itself, so no Solver, Builder, marker or Auditor meets it. An author can write any rung on any task. The count of shortfalls per rung, which it hears after each try, and your blind rung show whether that happened.

## 2. Edit the shared guidance

`src/examiner/difficulty.ts` owns the scale, its examples and the replies to a try, and stays its own file (operator, 20 December 2026). `src/examiner/commission.ts` owns what a new kind of work is and how it is charged. `src/examiner/prompt.ts` owns task writing and comparison feedback. `src/examiner/draft.ts` gives the same text before the contract freezes. `test/draft.test.ts` checks both prompts and keeps evaluated domains out of the examples. For new examples, have two independent readers assess their depth blind and revise any that depend on unstated information.

## 3. Validate via prompt diff, paired seats & fresh campaigns

Inspect exact prompt diffs via `live-seat.ts prompt` and run a blinded actor walkthrough (`live-seat.ts actor`) before any operator-approved paired live seats (`try-before-launch/references/live-seat.md`; `compare` at matched cuts with matching `--reviewer` and `--reviewer-effort`). To compare power zones and supply on a fresh control/treatment campaign pair (`runs fresh ... --at <commit>` on the same domain, login, and host class):

```sh
bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log or campaign name>...
bun run wri reader aim --log <campaign folder>
```

## 4. Recurring ways an exam loses depth

Check these before changing a brief, the draft gate or the contract.

- **Traps instead of work.** Asked for what a careful generalist would miss, an Examiner plants a hidden rule, a faulty file or a disputed convention. The gap it leaves is then mostly its own key: of `32` late `jobstat` tasks on which the plain agent fell short twice, `6` keys were sound. Asked for one plausible way that the files rule out, it plants a flaw with a textbook name, and the plain agent looks for those unasked: ten such tasks in a row left it at `0.95` by code. Its own rival is no guide, since `61` invented ones had a median of `0.46` where the plain agent had `0.98`. Ask what the plain agent will do, let it try, and charge a plan its cost, never its distance from the author's plan. More units under one limit made older tasks no harder: `10` of `55` had a try under `0.9`, against `53` of `306` others.
- **Turn-0 contract narrowing.** Freezing the contract and the checker together tempts the Examiner to reduce multi-artefact work (`.xlsx` workbooks, `.sqlite`, `.ipynb`, figures, `.docx`/`.pdf`/`.md` memos) to 1–3 flat CSV numbers that are easy to grade. Later variety between families cannot restore the lost workflow depth (about 7–9 solver turns, against about 28 in external work). Keep contracts open to deliverables that suit each family, and interpret hidden checkpoints per task instead of through one fixed schema.
- **Latent-parameter shortcuts.** An analytical brief built around unstated parameters of a data-generating process steers the Examiner towards synthetic parameter recovery. Coupling between stages, diagnostics, figures and justification then become optional. Open a brief as a coherent commission (`"Build a harness for..."` with `Harness` and `Evaluation` sections), without bare fragments or benchmark leaks. A list of working steps steers the Builder instead: it builds a tool for each step, also for what the plain agent already does.
- **Prompt drift.** Where revised briefs share one external baseline, stay within about 400 words, with at most 30% added or removed and at most 30% replaced against the original text. Beyond that the runs no longer answer the same question.

## 5. What to claim

Claim "the exam is harder" only when blind difficulty distributions or fresh comparison headroom exceed control; claim "supply rose" only when held-task share rises and time to first comparison falls across fresh campaigns replicated in a second domain.
