# Which tools save work on unfamiliar tasks?

Keep the Solver free to choose native calls, shell commands or ordinary code. Measure the work a tool replaces, the mistakes it prevents and what the recipient can use. A rare tool can earn its place by preventing an expensive error.

## Evidence from Jobstat v19

In the second starter comparison, the promoted harness won 12 tasks, lost two and tied three. The Judge decided all 12 wins. The cost analysis includes three further tasks set aside for defective checks. Each arm ran Opus 5.5 medium twice on all 20 tasks.

| Across 40 attempts per arm | Starter | Promoted |
| --- | ---: | ---: |
| Median first request, including cached input | 6,098 tokens | 45,284 tokens |
| Median first cache read | 2,028 tokens | 36,317 tokens |
| Turns | 243 | 268 |
| Summed solve time | 2,112 s | 3,581 s |
| Model charges from turn usage | $5.50 | $9.46 |

The difference between arm means on each task ranged from 39,183 to 39,189 opening tokens. The harness had 29 native tools with 471 parameter entries. The cached prefix grew by 34,289 tokens. The guide and other instructions also changed, so the exact cost of the schemas alone is unknown. Of the $3.96 increase, cache reads and writes accounted for $3.61 and output for $0.35. Later turns include tool results and conversation history.

On the designated five external queries the Solver fitted regressions in all five, but called only input inspection and deliverable checking among the custom tools. It had invoked the regression program through Bash in the campaign. Several external analyses needed residuals, influence measures or a runnable sequence of fits. The wrapper returns a table of estimates and fit statistics. Missing diagnostics, poor discovery and a preference for a single reproducible script are competing explanations for non-use.

Those five queries are development evidence. The Judge credited 123 of 135 component criteria. Ten of 11 failed rubric groups missed one criterion each, accounting for 80 of 86 points lost. Check whether each omission mattered to the recipient and was inferable from the public request. A hidden preference is weak evidence for changing the harness.

## Evidence across domains

For each archived comparison against the starter, the ratios below divide the harness's mean by the starter's over the same tasks. The table gives the median comparison for Opus.

| Domain | Comparisons | Tokens written | Time | Cost | Opening request |
| --- | ---: | ---: | ---: | ---: | ---: |
| `buffer` | 37 | 0.13 | 0.06 | 0.32 | 1.2 |
| `truss` | 8 | 0.59 | 0.94 | 0.65 | 1.3 |
| `jobstat` | 31 | 1.03 | 1.01 | 1.29 | 2.5 |

Where the harness runs a search the Solver would have to write, it replaces work. In `jobstat` the Solver keeps writing the analysis and mostly calls the input inspector and the deliverable checker. Some of those harnesses still won their comparisons, so tokens written measure replaced work and say nothing about quality. The ratios describe these harnesses and do not show why a tool was passed over.

## Five priorities

1. **Test what the Examiner makes possible.** Keep the domain brief fixed initially. It already calls for usable files and independent checks, yet none of 1,019 saved solves across two campaigns contained a workbook, notebook or PNG. Test whether a changed source or population must propagate through two dependent results. Challenge the draft and a later family with a polished stale result and an equally sound alternative layout. Let the Examiner choose the format.
2. **Make the Builder earn the cost of each registration.** Find repeated work in released traces. Try extending an existing operation only where that removes a step. An input inventory might expose join exceptions or save a reusable mapping. A fit might return diagnostics alongside estimates. Keep a plain script when the recipient needs to rerun it without the harness.
3. **Measure the discovery cost.** Compare full and concise descriptions with unchanged parameters, implementations and guide. Native descriptions and CLI help share one definition. Preserve prerequisites, units and failure conditions. Test cold and warm starts and a rare but consequential method. Drop the shorter version if discovery or correctness deteriorates.
4. **Test the checker against real file contents.** Two submitted Word documents were each reported as one word. Both contained over 2,000 word-like tokens in their XML. Exercise the generated checker on supported and unreadable formats, unrelated scratch files, missing requested outputs and inconsistent results. Verify the checker directly. The host can allow submission on a repeated warning, a successful exit or an execution exception. Acceptance alone cannot prove validation ran.
5. **Trace feedback through the next freeze.** The current Practice Auditor already asks about repeated work and recovered errors. Follow a released pair through a message, the Builder's change and a second unfamiliar family. Record whether the message arrived before freeze and whether the tested revision was the submitted one. Keep private evaluation evidence out of these exchanges.

## Test order and stopping decisions

First replay the recorded checks and verify native and CLI parity on synthetic inputs. Read the matched external comparison at fixed effort. Keep all eight tasks visible and report the designated five separately. A historical high-effort baseline cannot establish a medium-effort gain.

Before new paid tests, choose a fresh task mix and set tolerances for blind quality, validity, time and spend. Test the smallest removal that could change a decision. Compare all registrations with a reduced set while keeping the guide, executables and hook fixed. Removing a registration also removes its generated CLI entry. This measures the combined interface. The existing `programs-of:` control instead removes the guide and retains the tools and hook.

If removing a group preserves quality and validity while reducing cost or time, prefer the smaller interface. Check the effect after a repair opportunity against the same reference. A campaign that ended before a retry leaves delayed gains unresolved. Confirm improvements on unused tasks. See [blind review](promotion-review.md) and [transfer criteria](v1-bar.md).

## Deferred experiment: select native tools by relevance

Only revisit embeddings if a concise catalogue still costs too much or hides useful operations. The [external runner](../../studies/harness2/runner.ts) opens with directions to a file. Ranking on that message would mostly distinguish paths. Use the actual public brief when available and test discovery after the first file read. Exclude private evidence, task IDs and benchmark labels. No external service should receive workspace contents.

Compare the full set and a simple text ranking with roughly ten tools selected by embedding the public request and tool descriptions. Ten is a trial size. Keeping the full CLI while shortening the native list requires separating them in the host. Test discovery after file inspection, rare methods, misleading names and late changes of approach. Include selection latency, missed useful tools and end-to-end cost. Drop retrieval if the simpler approach works as well.
