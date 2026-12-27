Read this reference for the Builder and Examiner conversations, recorded campaign moves, and the
Builder's clock. It expands `AGENTS.md` section 4.

## 4. The Harness Builder

A single Builder conversation and workspace remain open across campaign tool calls
(`tools/campaign/harness-builder.ts`). Conversational continuity is central to the design, so any
controller change that drops the Builder conversation is a regression. `test/builder-led.test.ts`
verifies this execution path without a live model; any empirical gain from continuity itself remains
unclaimed.

The Builder calls `compare` from its workspace. The host freezes the pair, asks the Examiner
for new tasks and registers the held-out draw before any solves. The host releases the opening
examples for practice and, after each comparison, every task of it.
The same Builder conversation receives the result and continues across promotions.

**The Practice Auditor reviews the campaign at two fixed places inside `compare`.** `compare` first
waits for outstanding work. Before the freeze the work part reads the harnesses and practice work and
writes to the Builder alone. `compare` returns the Builder’s warnings once, in the same notice as
practice or releases that arrived meanwhile. If the Builder edits `harness/` to a new digest and
calls `compare` again, the work part gets one recheck (`practice-<last>-before-2-work` with
`harnesses/previous/` staged alongside `harnesses/candidate/`); a third call, or a repeat of the
same digest, goes ahead without another review. The Examiner reads its warnings at the top of its
next writing request. After the report and the release the Auditor reviews again, and its warnings
come with the result. At a pause it waits, since nobody would read it. A review that a pause or a
restart prevented runs when the conversation opens again.

After each comparison, and before the first freeze, a separate exam part runs and writes to the
Examiner alone. The two parts keep independent persistent conversations across the campaign under
`auditor/work` and `auditor/exam` (with separate Claude transcripts); neither inherits the other’s
transcript or messages. A copy of the campaign without a part’s folder, or a seat on `agy`, starts
that part afresh with only its own earlier messages. Each message is a `referee.practice` event of
its own as soon as it is sent. The event that closes a part has a reader name with the last comparison, the place and the part
(plus `-2-` for the single pre-freeze work recheck on a revised digest), and a part recorded under
that name does not run again. A crash, a limit or a spent budget ends the review and never the
comparison.

**The Examiner conversation rests between requests.** An explicit `finish` records `exam.finished`
and suspends the conversation even if no task was added. The clock stops until the next request.
The host resumes the same Examiner across promotions, with fresh limits and the changes since its
last request (`conversing`, `wakeMessage`). The host counts eligible additions as progress towards
the next comparison. Repeated empty requests consume supply patience. The Examiner can close with
the Builder, on a halt, crash or exhausted limit. A later conversation reads the log and retained
home. Rehearsals open each request afresh.

**The move table enforces conditions rather than directing the model.** When the move table requires
a different action from the one the Builder requested, the tool executes the required action and
reports what it ran (`comparisonOf`), preserving the three invariants in `AGENTS.md` section 4. The
host promotes a winning candidate as soon as its comparison reports a step (`promoteMade`), or waits
for `promote.ts` under `--hitl`.

**Recorded moves.** Starting a move appends `campaign.move` to the log, tagged with the move table's
row and reason when it matches the table, or `led` when the Builder initiated a different action
(`asked` in older logs); the Builder conversation itself is recorded as a `build` move coded `led`.
Actions refused before starting or producing no effect write nothing, whereas a refusal occurring
after a move starts still counts against `--moves`. The Builder is never shown the move table's
recommendation, and controller rationales never cross to any seat.

**The Builder's clock.** Comparing the working directory freezes a harness snapshot
(`build.checkpoint`) without ending the conversation. Session turn limits span the entire
conversation, whereas the wall-clock deadline tracks only the Builder's active time and pauses while
a campaign tool runs; otherwise a long comparison hitting the Builder deadline would be misreported
as a host failure (`Bench.within`, `src/builder/tools.ts`). A recognised provider wait pauses the clock and resumes the same
conversation without repeating the opening or the previous tool call.

**Compaction and recovery.** The backend compacts in place. The next tool result includes the
opening record and current limits. A campaign using Pi Durable keeps its conversation in `builder-pi/`
and its working files in `builder-work/` beside the log. Only the workspace is visible to the Builder.
A pause or crash leaves `build.started` open. Relaunching the same campaign reopens Pi’s root
conversation with the recorded limits and the active time through the last logged turn or call.
Claude also needs the saved SDK transcript. The log and Pi commit separately, so a crash inside
a tool can leave partial work. A lost conversation after a recorded turn, a missing workspace, or
an interrupted legacy or Antigravity Builder cannot open a replacement.

Manual sessions
(`tools/campaign/session.ts`, `round.ts`) omit the campaign tools and use separate prompt texts (`SAID`,
`src/builder/prompt.ts`).
