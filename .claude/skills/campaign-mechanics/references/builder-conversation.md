Read this reference for the Builder and Examiner conversations, recorded campaign moves, and the
Builder's clock. It expands `AGENTS.md` section 4.

## 4. The Harness Builder

A single Builder conversation and workspace remain open across campaign tool calls
(`tools/campaign/harness-builder.ts`). Conversational continuity is central to the design, so any
controller change that drops the Builder conversation is a regression. `test/builder-led.test.ts`
verifies this execution path without a live model; any empirical gain from continuity itself remains
unclaimed.

The Builder calls `compare` from its workspace. The host can release practice, ask the Examiner for
more tasks, or compare the frozen candidate. The same conversation receives the result and continues
across promotions and starter checks. A comparison fixes its held-out draw at launch.

**The Practice Auditor revisits fresh practice after candidate comparisons.** The host starts the
campaign reviewer in the background while the Builder and Examiner continue. Before freezing,
`compare` waits for outstanding work. One notice covers any advice, completed practice or new
releases that arrived while it waited. The Builder can revise the harness or call `compare` again.
The Auditor can inspect passing attempts as well as failures. A later review asks what changed
since its previous assessment. Pi retains its own conversation and workspace across reviews.
Antigravity starts with a fresh workspace and the last explicit handover. `send_message` closes the review
and addresses the Builder at the next tool boundary, the Examiner on its next writing request, or
both by default. A plain response sends nothing. `referee.practice` records the cost and any
handover. Interrupted reviews without a handover leave the evidence available for another pass.

**The Examiner conversation rests between requests.** Each `examine` call represents one request
(`conversing`, `tools/campaign/campaign-actions.ts`). Once the request has supplied the needed tasks or
its `finish` call is accepted, it logs `exam.finished` and suspends without consuming any timer
until the next request arrives. The next request resumes it with only the events reported since it
last ran (`wakeMessage`, `src/examiner/prompt.ts`), providing neither a target count nor a numeric
goal. Each request receives fresh turn and proposal limits. The Examiner conversation closes
together with the Builder conversation (`closing`), on a campaign halt, after a crash or limit
exhaustion, or on the first request following a promotion (`examineAction`); the subsequent request
then opens a fresh conversation from the log (`heard`) while preserving its home directory.
Rehearsals always open each request afresh.

**The move table enforces conditions rather than directing the model.** When the move table requires
a different action from the one the Builder requested, the tool executes the required action and
reports what it ran (`comparedOf`), preserving the three invariants in `AGENTS.md` section 4. The
host promotes a winning candidate as soon as its comparison reports a step (`promoteOwed`), or waits
for `promote.ts` under `--hitl`, and starts the post-promotion Examiner session specified by the
table.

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
