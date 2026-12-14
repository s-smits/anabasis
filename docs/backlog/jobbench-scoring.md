# Scoring a promoted jobstat harness on JobBench against Harness²

Status: the scoring path is present in source (`studies/harness2/score.ts`, #592) and exercised
on 4 November 2026 for Harness²'s held-out harness and the Starter, and on 5 November for the first
promoted jobstat harness (digest `f04b0aad`). That arm has one rollout a task, so the study has no
reading yet that names a winner (item 3). Its scores are under "How it came to be".

## The question

Does a harness that Anabasis built on its own jobstat exam score higher on JobBench than the
harness Harness² built on a neighbouring JobBench task, for one solver, under one judge?

Every arm is one frozen harness. The solver is the same for every arm (Opus 5.5 at high, $5 and
3600 s an attempt, a second attempt only when none is delivered), and so are the task's prompt and
input files and the rollout's environment. JobBench's own `eval/judge.py` scores each deliverable
against the task's `RUBRICS.json`, on Opus 5.5 at medium, with the same flags for every arm. The
score is the rubric points awarded out of the task's maximum. Only the harness differs.

The arms:

- **builtSolver(Opus 5.5)**: the campaign's promoted reference, written out by `claude-export.ts`
  (`--arm <campaign>`). This is the arm the study exists for.
- **Harness² held-out** (`--arm heldout`): task N under the harness Harness²'s sweep built on task
  N-1 of the same profession. Neither harness was built on the task it is scored on, so these are
  the fair tasks, those that are not a profession's first.
- **The Starter, the bareSolver (Opus 5.5)** (`--arm starter`): the solver under the Starter Built
  Harness, the floor both are read against. The Starter Pack is what a campaign begins from, that
  harness with the Builder's account of a harness's files (`AGENTS.md`, section 3).

One input still differs, and every reading says so. Harness² knows the benchmark's tasks: it built
its harness on a neighbouring JobBench task, from rollouts that answered that task's real request
and files, though its sessions are shown no rubric and no grade (`noGraderVerdicts`,
`h2/recursion.ts`), and it writes no task of its own. Anabasis never saw a JobBench task: its
Examiner wrote every task its harness was built on, and its own checks graded them
(`studies/harness2/README.md`, "Read every result against how uneven the comparison is"). So the
premise is that a reference close to Harness²'s held-out arm, within the spread of two rollouts,
already answers the question; level with it is a strong reading and above it the aim.

## Intended changes

1. **Score a promoted jobstat reference again after a further promotion.** The first promotion was
   scored on 5 November. Each newly confirmed reference is read as run-improvement-campaign sets
   out ("The outside aim"), whose eight tasks replace the pilot's eight for a reference's read.
2. **Correct the pilot's label.** In the pilot of 3 November the arm named "anabasis" was the
   Starter (digest `6af25e7a`, exported from a campaign that had promoted nothing), so its 298 of
   550 is a bareSolver score, not a built one. The pilot's `final.json` and any text that cites it
   should say so.
3. **Two rollouts an arm and task before any claim.** One rollout a task is weak evidence (rule 6).
   The pilot's per-task scores move by up to 24 rubric points between arms on one task. A reading
   that names a winner needs at least two rollouts a side, read as a paired test over tasks.
4. **One judge at a time across arms.** `score.ts` judges one task at a time within an arm and
   attributes dollars by the shim log's window. Two arms judged at once share windows, so each
   arm's judge dollars count the other's too. Run arms one after another, or judge several arms in
   one process.
5. **Carry a harness's own tools across the export.** `claude-export.ts` drops `agent/tools.ts` and
   `agent/tools-spec.json`, since Claude Code has no pi tools. A built harness whose gain sits in
   its own tools loses that gain on JobBench. Either port the tools (an MCP server or a script in
   `scripts/toolchain`) or score on pi, and say in each reading which one ran.
6. **Name the login a bench pays from.** The study's wrappers take a fixed login from the
   environment. A bench is a paid simulation and should take `--login` and appear in
   `runs active` as a seat does.

7. **Read a size that can show something.** Five fair tasks with one rollout each cannot clear
   0.02 even at five wins to none (a sign-flip p of 1/32). Add rollouts, a Starter A/A beside the
   comparison, and per-task paired differences beside the summed points, since a summed total
   weighs each task by its maximum.
8. **A rollout ended by a limit is a non-result.** Present in source from `8eba94a95`: a result
   the API ended in error is refused and rolled again, and a rollout that ended at its own turns or
   budget stays the arm's fail.
9. **Name each arm's tree in its record.** A held-out record stores `heldout` rather than the
   harness of the task before, so the record alone does not say which tree solved it.
10. **Close the store to the solver, and widen the check.** Partly present. Since 17 November the
    Linux runner's sitting runs each rollout's `claude` in namespaces that show it the store, the
    checkouts (the JobBench checkout's rubrics among them, its interpreter excepted), the logins
    and keys and the Docker socket empty; `score.ts` itself walls nothing, so a rollout elsewhere
    sees them all. Present in source from this change: the trajectory check also flags the store,
    `model_output`, `model_traj`, the checkout's `dataset` and `eval`, `huggingface.co`, `hf.co/`,
    `google-research/harness2` and `workbuddy`, read without case; the workspace names the task alone; and the
    sweep's runner no longer passes `LABEL`, `TASK_IDS` and `TASKS_BASE_DIR` into the solver's
    environment, which named the arm and the store to every command. A search of the 101
    trajectories on record on 20 November found none of these names but the interpreter's path in
    tracebacks, and every fetch went to a public data source; 25 of them, of 13 and 16 November,
    ran before the mask. Still open: the network reaches `hf.co` (the resolver block in
    `studies/harness2/README.md` is applied nowhere), and `claude`'s login token is readable to its
    commands, through the environment they inherit and through `/proc/<pid>/environ` of `claude`
    inside the namespaces, shown on 20 November with a stand-in token; keeping it out takes a proxy
    that holds the token outside the namespaces, as `pi-solve.ts` keeps a provider's key on the host.
    A `pi:` arm is open too: `pi-solve.ts` runs its shell and file tools on durable's own host
    environment, written for a benchmark's container, and the sitting masks `claude` alone, so a
    `pi:` arm on a bare host sees the store; none has been rolled there (0 `pi-durable` records on
    20 November). Walling it takes the campaign's seat folders and command wall (`runSandboxed`,
    `src/tools/command.ts`) behind both kinds of tool, not a switch, so it waits for the first such
    arm.
11. **Price every build on one meter.** Harness²'s build is read from Claude Code's
    `total_cost_usd` and a campaign's from `billedAll` at list price.
12. **Say which programs cannot run on JobBench.** Present in source from this change, as a class:
    where a harness has programs, `claude-export.ts`'s note says that those written for the other
    runner's files (opening `input.json` or a `public/` folder, or checking `answer.json`) find none
    of them here. It names no program one by one, so a score is still read without a list of which
    the solver could use. A jobstat harness's programs read that exam's layout:
    `profile-workspace` needs `public/task.json`, which no JobBench workspace holds, and its guide
    says to run it first.
13. **Keep the toolchain's links in the export.** Present in source from `8c876e7bc`: relative
    links stay relative, where 7 of them, `bin/python` among them, dangled once the export was
    renamed into place.
14. **Make what the export tells the solver true.** Present in source from this change: the note
    over every exported harness, the starter's included, says that whatever the guide says of a
    limit on turns or time, of checking or submitting an answer, or of scoring belongs to the other
    runner and does not hold here. The guide's own text, its "20 turns and 30 minutes", scoring
    section and path layout, stays beneath it unchanged. This changes what the study's solver is
    told. It is a change of its own so that it can be ablated: the same kept harness exported at
    the commit beneath, rolled beside it, says whether the note moves a score, and a note that
    moves nothing is taken out again.
15. **Measure the noise before any further arm.** Grade the existing deliverables of the 11 split
    rubrics twice for the judge's own noise, then run a Starter A/A interleaved under one condition.
    The 8 tasks may serve for noise, since no proposal came from noise. An arm whose changes came from
    reading them runs on tasks nobody has read (`comparison-review`, "A proposal tested on its own
    tasks").
16. **Read the judge's view beside every score.** Present in source from this change: each
    `score.ts` record names the files the judge's reader cut (`cut`), and `score.ts table` marks
    such a cell `CUT <n>` and adds a `fair uncut` block over the fair tasks with no cut file in the
    record of any arm it shows (`--name <a,b>` shows a pair alone). `eval/judge.py` cuts each file at
    200,000
    characters, counts embedded figures against that, and reads only `text` notebook outputs. Read it
    apart and report it beside the official score (`comparison-review`, level 6). Counted on the
    store's deliverables through the judge's own converter on 11 November 2026: the workbook of
    `social_science_research_assistants/task2` passes the cut in 15 of 15 (208,000 to 260,000
    characters, two data sheets ahead of the summary sheets), and the judge's reasons name a cut in
    2 to 6 of that task's 9 rubrics in each of the 13 judged, 5 or 6 in 11 of them; the memo of
    `statisticians/task1` passes it in 6 of 13 (202,000 to 468,000); on `statisticians/task2` and
    `task3` only source data an arm copied beside its answer passes it, but for one report workbook.
    A wider cut is read apart, on stored deliverables and for every arm alike, with `compare.ts
    rejudge ... --cap <chars>` and `agree ... --cap <chars>`; the official score keeps judge.py's.
    The table also prints, beside an arm's points, the criteria the judge passed of those it read
    (`criteria N/M`, from each rubric's `criteria_passed` and `criteria_count` in the judge's
    details, `?/?` where a store holds none for a record). A rubric pays its weight only where all
    its criteria pass, so a difference of 7 criteria of 241 read as 32 points of 550 on 5 November
    and one of 2 of 225 as 36 of 518 on 16 November; points stay the official score, and the
    criteria say how near a tie it was.
17. **Benchmark 20 tasks, 31% of the 65, in the professions closest to the prompt.** The three
    professions the prompt names hold 8 tasks. The other 12 come from the highest ranked professions
    of two tasks or more, whole, with two sides an arm (`studies/harness2/compare.ts plan --tasks ...
    --burned "" --repeats 2`): `supply_chain_managers` (2), `sociology_teachers_postsecondary` (3),
    `computer_and_information_research_scientists` (2), `computer_user_support_specialists` (2) and
    `management_analysts` (3). One read-only subagent ranked the 32 other professions on their public
    instructions and workspace file names, before any rollout and with no score. Its order is loose:
    44 of 57 fits are 3 to 5 of 7, and ties inside a band follow only a tie-break. The higher ranked
    professions of one task are passed over, since a stream's first task has no held-out score. The
    test is parity, whose margin goes in the prediction. A further benchmark, from professions the
    prompt does not reach, reads transfer out of the domain, and `plan` draws that by default.
18. **Ablate Harness² at k=5 beside its k=1.** The reproduction runs k=1 only: `h2/recursion.ts`
    fixes `k: 1` and delivers its one final without a selector session. The paper reads k=5 above
    k=1 in each of its four settings on WorkBuddy-Bench Code (80.8 against 76.5 and 81.0 against
    79.4 under Gemini 3.5 Flash, 81.9 against 77.1 and 77.2 against 74.9 under GLM-5), so the arm
    on record is the method's weaker setting, and a reference level with it is not yet shown level
    with Harness². Port k above 1 (`K` candidates a scope, `K` compositions and the selector
    session, `4K` rollouts and `3K` improver sessions a task), then score k=5 held-out on the fair
    tasks beside k=1 rolled afresh in the same sitting, two rollouts an arm and task. The fork's
    own `--k 5` runs under another runner, so it would change two things at once. A build at k=5
    costs about five times the k=1 record in sessions, and only what it delivers is judged, since
    no session of the build reads a grade; that is an estimate to
    reprice from the first task; the ablation waits for a login with room and the operator's cap.
19. **Roll the arms afresh in one sitting, for one full comparison table, once the logins' weeks
    have reset and the current batch of fixes has landed on the stack.** A fresh Starter at two
    rollouts a task, Harness² held-out again, and the reference of every jobstat run that reached
    two promotions and has no read (four were investigated from 10 to 12 November with none), each
    that can still be exported, over all eight tasks (run-improvement-campaign, "The outside aim").
    Harness² at k=5 joins the same table once item 18's port exists. No stored record stands in for an arm:
    the export and the scoring changed after every record in the store but those of the last two
    arms of 9 November, and item 16 changes what a table prints. It runs after the batch, on the
    operator's word for the paying login and the cap, with its prediction written first.
20. **Count what holds a built harness back before loosening anything.** On the benchmark no
    limit and no refusal was met: 71 of 71 rollouts ended `success`, the dearest at 3.51 of 5
    dollars and the longest at 1,349 of 3,600 s, and a rollout there runs behind no wall. What the
    record shows is a harness that works less. The exported reference `f04b0aad` sent fewer
    messages than the Starter on each of the eight tasks (375 against 536 in all, 13.89 against
    17.66 dollars; one rollout a task, so a direction), each rubric it lost was one criterion
    short on a statement it left out, and no program of a harness was called in the 15 rollouts
    of 9 November. Its guide tells the solver of 20 turns and 30 minutes, which hold in a
    campaign and not here (item 14). Four counts in campaigns' own logs come before any change,
    each read under the reference and under the Starter: the share of solves that end on a limit
    of turns, minutes or prompts; the wall's refusals a solve and a Builder session; the share of
    solves in which each program of the reference is called and exits 0; and the share of a
    guide's words that restate what the host already tells the solver. A limit that binds, a wall
    that refuses work a solve needed, or a guide that carries the host's limits are three
    different owners, and a campaign's limits and what a solver is told are the operator's.

    **Counted on 11 November**, in two finished jobstat campaigns kept apart (547 and 1,087
    finished solves). No solve ended on a limit of turns, minutes or prompts: the most any used
    was 16 and 12 of 20 turns and 787 s and 577 s of 1,800 s. A refused call occurred in 17 of
    547 and 29 of 1,087 solves (3.1% and 2.7%), each of which still passed, and in 0 of 185 and
    4 of 422 Builder calls; both campaigns ran before the macOS wall denied by default, so these
    describe the earlier profile. Each promoted reference's answer program ran without error in
    at least 99% of its comparison solves, while its profiling programs ran in 0 of 214 and 7 of
    442. Between 1.4% and 3.4% of a promoted guide's words restate what the host tells the
    solver, and none of the five guides states a limit (the exported `f04b0aad`, from an earlier
    campaign, does: item 14). So inside a campaign no limit, wall or guide holds the harness
    back, and nothing is loosened. What the same logs show is the benchmark's direction: the
    median turns of a comparison solve fall with each promotion (8 under the Starter, then 5 and
    5 in one campaign and 5, 3 and 3 in the other). The exam selects a harness under which the
    solver does less, so the owner is what the exam's validity checks, which rejected
    one of the larger campaign's 1,087 finished solves (four more were provider non-results) and
    so separated no two harnesses there.
21. **Roll an arm only where its programs run.** Present in source from this change: before a
    rollout, `score.ts` refuses an exported arm whose tool tree holds a binary of another operating
    system or processor (`foreignPrograms`, `studies/shared/bundle.ts`, which until now read a tree
    for the container's platform alone). Every campaign has run on a Mac, and the export copies a
    tool tree as its host built it: of the 11 built arms' trees in the score store, 10 hold 180 to
    254 programs a Linux x86-64 machine cannot run, and all 11 pass on a Mac. Rolled on Linux, such
    an arm would lose its packages and read lower for the platform alone. The refusal makes no arm
    runnable there. For that the export must rebuild the tool tree where it rolls (the trees are
    Python package folders and whole interpreters, so the same package versions installed for that
    platform), which changes what a solver is given and is the operator's decision. A `tree:` arm
    is not checked.
22. **Fix the confirming comparison's set and conditions before a read claims.** The eight tasks
    of the outside reads have been read to explain results, so they steer and cannot confirm,
    and the 20 of item 17 are the set that can. Two terms are open and are the operator's.
    The set: `compare.ts plan` closes the whole profession of a burned task (`fixTerms`), and
    the eight lie in five professions holding 13 of the 20, so 7 tasks in three professions
    remain, where a burn by task would leave 12. The conditions: `compare.ts run` rolls three
    tasks at once (`AT_ONCE`), and an outside read rolls one at a time on a machine kept idle,
    so a comparison rolled as it stands is read under another load than every read before it.
    No reader counts consecutive reads above the Starter either, and none is added: a count of
    reads on the eight tasks would be a second claim on a set that can make none.
23. **Name a harness's programs to the solver by path, as its own to change.** Present in source
    from this change. An audit of the export on 17 November found the carrying sound and the
    telling at fault. Staged as a rollout stages it, every entry of the reference's 17,145 under
    `scripts/` arrives but the interpreter's caches and two empty folders, each link as the file
    it pointed at and no file without its execute bit; its five programs find their interpreter
    from their own place and hold no path of the machine that built them. Yet the guide names
    each program without a folder, seven names in all and none with a path, and the note said
    that nothing puts them on the PATH and that those written for the other runner's files find
    none of them. In the eight rollouts of 16 November each solver looked at the folder once,
    started its interpreter once or twice within its first three commands, in six rollouts to a
    failed import of a package that tree does not hold (openpyxl seven times), and never named
    the folder again. The note now lists each program by its path and says they are the
    solver's to run, read and change; its first paragraph, the only one a harness without
    programs gets, is unchanged, so the Starter's export and its rollouts stand. Not done: the
    harness's interpreter still lacks what the benchmark's deliverables are written with, two of
    the five programs read the exam's own files, and nothing is put on the PATH (the
    pilot's line of 9 November that did so hid the machine's packages). Settled by a count that can fall either way: the
    commands of a fresh rollout that name one of the listed programs, and how many of those
    exit 0.

## How it came to be

- **3 November 2026.** The pilot set Anabasis against Harness² on eight JobBench statistics tasks.
  On the fair five, scores out of 296 were: Base 202 (Harness²'s own base harness, stock Claude
  Code with an empty guide), Harness² k=1 194, Harness² held-out 146, and the arm labelled
  Anabasis, in fact the Starter, 168. The judge cost about $422 over 243 calls.
- **4 November, about 05:00 UTC.** The operator asked to "run 10% of the jobstat comparison to
  optimize and prepare the system - use latest jobstat harness present", with the existing copy
  mechanism for the harness. The first plan scored the newest kept jobstat harness, a Builder's
  unpromoted candidate, beside Harness²'s held-out harness and Base. The operator: "why 'scores it
  against Base.' ? we want to compare it against harness2 - ensure inputs and outputs are the same
  right? What are we measuring exactly? use the same judge to set up the scores for the harness".
  Base left the plan.
- The operator, on the unpromoted candidate: "okay so we first have to wait for a promotion, test
  for now on the bareSolver yeah". The candidate's arm was stopped mid-rollout and the Starter took
  its place. The operator then asked for a job "when jobstat has reached 2 promotions to launch
  subagent to handle everything regarding this", and: "we can run harness2 already right now". The
  Harness² held-out and Starter arms run on statisticians/task2, then on the other four fair tasks.
- The operator then asked for an independent reviewer "to see if the comparison is fair and
  inputs/outputs make sense". It found the solve, the tools and the judge's flags equal for both
  arms, and items 7 to 11 above. It also found that the remaining tasks ran all of one arm before
  the other, so a later login limit or a busier host would fall on one arm only; the remaining tasks
  were rerun as pairs, both arms side by side one task at a time. Its reading of what the score
  measures: the transfer gain of a harness Harness² built on a sibling task, over
  bareSolver(Opus 5.5), and not yet Harness² against a harness Anabasis built.
- **5 November.** The operator lowered the trigger: "one promotion would already be a great
  milestone, attune for that". A jobstat campaign at `ca526ad1f` promoted `f04b0aad` at 11:23 UTC, on
  comparison g-2 (13 won, 2 lost, 6 tied, p 0.0004). The objective carried all of it, 1,066 points
  to 0 on validity, with every solve of the 21 tasks valid. Its starter comparison g-3 read 12 won,
  6 lost, 3 tied for the reference, a step at 0.02 (p 0.011), so the promotion is confirmed. That
  reference and the Starter's three missing task1s were then scored between 12:02 and 12:44 UTC.

  | Task | builtSolver | bareSolver | Built minus bare | Harness² held-out |
  | --- | --- | --- | --- | --- |
  | biostatisticians/task1 | 64/72 | 54/72 | +10 | not held-out |
  | biostatisticians/task2 | 34/58 | 40/58 | -6 | 24/58 |
  | statisticians/task1 | 26/116 | 36/116 | -10 | not held-out |
  | statisticians/task2 | 48/66 | 46/66 | +2 | 46/66 |
  | statisticians/task3 | 38/54 | 44/54 | -6 | 34/54 |
  | social_science_research_assistants/task1 | 54/66 | 60/66 | -6 | not held-out |
  | social_science_research_assistants/task2 | 14/68 | 22/68 | -8 | 22/68 |
  | social_science_research_assistants/task3 | 32/50 | 40/50 | -8 | 40/50 |
  | All 8 | 310/550 (56.4%) | 342/550 (62.2%) | -32 | |
  | Fair 5 | 166/296 (56.1%) | 192/296 (64.9%) | -26 | 166/296 (56.1%) |

  The built harness led on 2 tasks of 8 and trailed on 6. A sign-flip over the 8 differences clears
  0.02 in neither direction (built above bare 0.95, bare above built 0.07), and one rollout a task
  and arm is weak evidence (rule 6). The Starter's own digest scored 298 of 550 in the pilot and 342
  now, but the pilot's arm ran under an interpreter with none of pandas, openpyxl and python-docx, so
  that gap of 44 is a change of condition and no measure of noise. No clean A/A exists yet. Neither
  arm has been shown better on JobBench. A step on jobstat's objective did not carry over at this size.

  Against Harness²: Harness² built its harness on the task before (k=1 on the task itself for its
  other arm), from its own rollouts there and no grade, while Anabasis never saw JobBench.

  Dollars at list price: the 11 new rollouts cost $20.78 to solve and $103.35 to judge, $124.13 in
  all. The records' judge dollars add up to the shim log's total for the window, so item 4 double
  counted nothing here. The built arm's build cost $145.42, so its system total is $159.33 (solve
  $13.90); the Starter's is $17.66 and Harness² held-out's $72.41 on the fair five. On the three
  task1s run side by side, the built arm solved for $4.78 against $6.87. All 98 judge calls answered
  and every rollout delivered on its first attempt. The login's weekly limit arrived 3 seconds after
  the last judge call, so no score was cut (item 8).

  What did not reach the rollout: `agent/tools.ts` and `agent/tools-spec.json` were dropped, which
  lost nothing, since this harness adds no tool of its own. Every rollout named the toolchain in its
  commands. `profile-table` printed a profile in 4 rollouts of 8, `statkit` was named in 2 of 8, and
  `check-answer` in none. `profile-workspace`, the guide's first step, ran in 2 and failed both times
  on the missing `public/task.json` (item 12). The solver ran at high under `claude -p`, with $5 and
  3600 s an attempt, where the campaign's ran at medium under pi with 20 model turns and 30 minutes.

  The operator then asked "maybe we did not copy everything and the system was brittle", and "launch
  another opus review subagent, only give it hints". Two reads of one store agreed. The copy held:
  8,353 of 8,360 kept toolchain files arrived unchanged, and the other 7 are item 13's links. The gap
  sits in the score's form: 189 against 196 criteria of 241 became 310 against 342 points, on 11 split
  rubrics of 68, and each of the 8 the built arm lost was one criterion short. The judge's cap (item
  16) cost the built arm 8 points that the Starter won with the same statement placed earlier, and cost
  every arm 32 more on one task. The built arm took fewer turns, 197 against 285, and neither read found
  that gap tracking the score gap. Only three task1s ran side by side (net -6 of 254); the other five
  ran about 31 hours apart (net -26 of 296). Asked "why not make the system more lenient", the answer
  was that nothing refused anything in any of the 16 rollouts, so leniency is not the lever. The three
  levers are making what the export says true (item 14), loosening the harness from its campaign, and
  widening what the harness was selected on. Those reviews had no ledger and no seal, which is why
  `comparison-review` exists.

  The operator then asked for "helper scripts right to properly run the comparisons from harness2",
  and for the size: "expand to 20 out of its 50+ or how much, like we need to benchmark at least 30%
  round off to good number". 30% of 65 is 19.5, so 20. Asked how Harness² does it, the record reads
  that it adapts on each task, with an invariant and a domain editor composed by an aggregator, and
  carries lessons in one library a profession. The operator: "Okay so Anabasis will most likely be
  worse than Harness2 if we run the full benchmark, which is fine, we should run the 20 queries in the
  domain groups that the prompt is most adhered to i think for now, if we can reach parity that'd
  already be sick" (item 17).

  On 11 November 2026 the operator asked whether Harness² had been reproduced "according to their
  results but with a different SDK" and model, which it had, at k=1 only. On the paper's table,
  where k=5 reads above k=1 in every setting: "oooh wow and they got better scores with k=5 ?",
  then "ahh we should still ablate the k=5 then, put in the backlog" (item 18). An arm at a dollar
  cap of 10 was asked for and withdrawn the same hour ("ok nvm then"), since no rollout had reached
  5. Asked whether the bare arm had silently run a stronger model, the record read that every
  stored rollout of every arm ran on Opus 5.5. The operator then: "what would you change in the
  Anabasis system to let it limit less and actually have the highest chance of being better? Maybe
  we limit it too much through sandboxing even though we've had quite a bit of fixes recently",
  and "we have to re-run the bareSolver and jobstat >2promos jobstat domainSolver right?", then
  "so put this int the backlog as well" and "we need to do that after current improvement batch"
  (items 19 and 20).

  The note of item 14 was written and held back as a change to what the study's solver is told. The
  operator handed the choice to their recorded design principles ("decide on my decision"). ScheduledAction
  to add it, for every arm alike and as a pull request of its own: a guide that states limits which
  do not hold is a wrongly tuned restriction, the note names nothing of the benchmark, and one
  change a pull request keeps it ablatable (items 12 and 14).

  The operator on the premise, the same day: "upgrade harness2 vs anabasis premise as well that we
  can come close to (if we don't make it's scores) harness2 but they KNOW the queries for the
  benchmark right? or they do not? during harness2 run do we also come up with our own queries to
  run?" The source reads: Harness² rolls the benchmark's own task and its improver reads those
  rollouts, with no rubric or grade in any session, and it writes no task; the two places above
  that said it built from the judge's scores were wrong and are corrected.

  The four counts of item 20 were read the same day from two finished jobstat campaigns, with no
  model. The operator, on what follows them: "Okay so most likely no bugs and we need to ablate
  all 8 or 10 queries further in 14 hours?", then, on the order, "yeah so after full
  improvement+simulation etc". The three arms and the note's ablation are rolled once the
  running campaigns' iteration is through (item 19).
- **12 November.** The store's records were read again: no arm was judged after 9 November, though
  four jobstat runs investigated from 10 to 12 November had promoted twice each, and no
  `outside-reads.md` existed. The Starter's two arms on record differ by 20 of 66 and 16 of 68
  points on the two fair tasks both hold. The operator: "we need to rerun starter on all 8 ... and
  also run harness2 on k=5", then "we should upgrade the Skill(s) to really demand this and also
  have a full comparison table in the future when [two logins] fully reset", "Also attune WRI for
  this", "or at least WRI invocations that we for jobstat should [check] if we did the 8 tasks
  already". So the iteration's driver now asks a jobstat run's investigation for its row (the
  `outside` gate of `wri2p2.ts next`), a read that waits is recorded as owed, and item 19 rolls
  every owed reference in one sitting for one table.
- **13 November.** The operator keeps one Linux machine for outside reads, one task at a time ("bc
  then it's all fair"), and asked for the Starter's eight tasks there, to read beside each jobstat
  run's ("run the 8 queries on it ... and compare with the multiple jobstat runs we run each, for
  each task consecutively"). Reading the stored trees for that machine gave item 21's count, so
  the Starter rolls there first and each built reference waits on an export for that platform.
  Its first task there was lost to delivery: the machine keeps a rollout's temporary folder and the
  score store on different filesystems, and the rollout moved its deliverable with a rename, which
  is refused across them (`EXDEV`), so the task was recorded as not delivered and scored 0 of 58
  with no judge called. A rollout now copies its deliverable (`rollout`,
  `da370b0f5:studies/harness2/h2/claude.ts`), since it removes its workspace either way. The zero was the
  second defect: the error was caught, the log held an attempt with a result, and scoring went on
  to judge an empty folder. A rollout is now on record only once its log holds the line it closes
  with (`rolloutLog`, `score.ts`), so one that threw or was killed before its delivery is a
  non-result and is rolled again. The record of that task says nothing about the arm, and the
  sitting starts again under a new name.
- **16 November.** A jobstat run's second promoted reference (digest `85bb56e6`, written for the
  Linux machine on the Mac that held its campaign) and the Starter were rolled there in one
  sitting, one rollout a task on the eight: 270 against 306 points of 518, with the Starter of
  13 November at 262. The operator: "does the starter reach higher scores than our custom jobstat?
  yeah there should be bugs for sure then, dive DEEP and fix all". Eight read-only reviews, one
  lens each, and counts over the store found no defect of the conditions, the export or the
  scorer. The session was the same in every rollout, and a rollout there runs behind no wall: the
  agent's own guards refused 1 command of the built arm and 3 and 4 of the Starters. The judge
  passed 174 against 176 criteria of 225 (165 on 13 November). The two arms differ on 9 rubrics of
  64, each by one criterion (7 lost, 2 won), and 28 of the 36 points lie on one task; the two
  Starter sittings differ on 12 rubrics and 44 points, so the read names no winner. The
  rollouts used the harness's programs little: of the built arm's 140 shell commands in 8
  rollouts, 17 name its program folder and 8 of those only look at it (`compare.ts levels`,
  which now prints both counts). Read again on 17 November by what each starts and what came
  back, the others hold the path of the folder's interpreter and none names a program of the
  harness: no command of the 140 names one of its five programs or five modules, so the first
  report's 0 of 140 was right of programs, and the 3 and the 9 after it counted the
  interpreter (item 23). What it built answers its own
  exam's estimation problems, and the benchmark's tasks ask for documents; the guide reaches
  every rollout as `CLAUDE.md`, so the count says how little the programs were used and not
  that the harness went unread. The table now prints the criteria
  (item 16). What a campaign's exam asks for is the query's and the Examiner's, and so the
  operator's.
- **17 November.** The operator asked for a loop "to automatically keep iterating until >> Starter
  score". Its first text in run-improvement-campaign settled and reverted a change by a count of
  the benchmark, placed a read by a rule of its own beside `trend.ts --bench`, and named a
  confirmation `compare.ts plan` refuses. Two read-only reviews found all three, and the text is
  now a table of what follows each place of a read, each row owned by a rule that stood before
  (item 22 holds the two terms left open). The placer now reads one part, and it places the
  reference of 16 November inside the Starter's spread on the fair five (162 points against 136 to
  216 of 296) as on all eight (270 against 210 to 314 of 518), so nothing follows from that read
  but the next one. The same day the operator read that few commands could have run a program:
  "okay wtf, make way more free??", "Remove all bloat, give agents enough freedom to fix", "or is
  the porting / extracting mechanism broken? audit everying (yourself)", and "the script to make
  it a standalone harness right and it should properly run the Program". Item 23 holds the audit
  and the change to the note. On the names: "note that Starter Pack is the Anabasis version of the
  bareSolver" and "bareSolver = Pi Durable base"; and on whether to fork the Starter Pack afresh
  from Pi Durable: "maybe if we surgically tune / patch and remove exisitng Starter Pack we're
  already there", then "ambitiously, remove what's needed and consolidate". A count over the
  record that day: of 1,252 distinct kept harnesses in 208 campaigns, 1,185 select all four of
  pi's coding tools, 21 in 9 campaigns declare a tool of their own, and none names the older
  `shell` preset. The export now moves a harness's tool tree into `scripts/toolchain/` instead of
  copying it, so a tree holds it once (17,111 of the reference's 34,265 entries were the second
  copy), and the `pi-agent-core` package, which nothing imported, is no longer a dependency.
- **18 November.** The operator settled the names: "set in agents.md three differences,
  Starter==bareSolver, Starter Pack and builtSolver". `AGENTS.md` section 3 defines the three, and
  the Starter arm is the bareSolver again, as before 17 November.
