# Rehearsal

A rehearsal runs a real campaign, Builder session or comparison with every model replaced by a script. Everything below the models is the production path, so it shows whether commands join up, how the run ends and what a campaign of that size could conclude.

It has no Auditor and does not check whether a paid launch would be allowed. A scripted solver runs one shell command and a scripted seat never crashes. Domain tools under the wall belong to `test/solve-sandbox.test.ts`, `test/darwin-seatbelt.test.ts` and `test/linux-bwrap.test.ts`, and crashes and rate limits to `test/host.test.ts`.

## Cut a seed

```sh
bun run runs seed --from <campaign folder> --points
bun run runs seed --from <campaign folder> --name sim-<what> [--before <id> | --events <n>] [--as-ran]
```

- `--points` lists the possible cuts and writes nothing.
- `--before <id>` cuts just before a draft, Examiner session, Builder session or comparison starts. `--events <n>` keeps the first `n` events. Without either, the whole finished log is copied.
- `--as-ran` finds or checks out the code the source run used. Both `rehearse` and `live-seat.ts start` say whether the code matches.

A seed without held-out tasks scores nothing. To rehearse without practice, cut before the first release and run `bun tools/campaign/prepare.ts <pack flags> --name sim-<what> --practice 0`.

## Run it

```sh
bun run runs rehearse --name sim-<what> --session b-2 --no-comparison                              # Builder session
bun run runs rehearse --name sim-<what> --id g-sim --new latest [--held pass:pass]                 # one comparison
bun run runs rehearse --name sim-<what> [--held old:new] [--starter pass|fail|none] [--supply N]   # campaign
```

It takes the usual flags except models and `--cap`, and keeps the settings the campaign recorded. A single comparison needs a frozen pair with its new tasks, so cut the seed just before one (`--before g-1`). A whole campaign needs `--supply N` for each comparison and a `--target` no smaller than `comparisonFloor` allows (5 at the default level).

- **Builder** adds one line to the guide, so each harness has a predictable digest.
- **Solver** follows `--held old:new`. `pass` submits an answer that was accepted before, `fail` one that was rejected, and `none` submits nothing. `--starter` sets the same for the starting harness.
- **Examiner** proposes the source campaign's later tasks, then up to `--supply N` copies. A copy keeps its family, so practised work returns in the next round.
- **Marker** decides each point from the answer's digest, so equal answers get equal marks.

## What to expect

The readings per script, as `test/round.test.ts` shows them on four tasks, two solves per side and `--level 0.10`. A campaign needs more tasks:

| Script | Reading | Why |
| --- | --- | --- |
| `--held none:pass` (default) | `step`, `valid.old` 4/0/0, `valid.fresh` 0/0/4 | Four wins give p = 0.0625 |
| `--held pass:pass` | `no-step` | Four ties |
| `--held none:none` | `no-step`, `unsolved` 4 | No valid answer, so each task stays as a tie |
| `--held fail:pass` | `not-scored`, `aside` 4 tasks, `counted` 4-0 | Rejections await a ruling. It becomes a `step` once `settle.ts` labels each `solver-fail` |
| A Builder edit that does not land | `no-change` | The harness froze to its parent's digest |
| `--held none:pass --starter pass --supply 40` | Repeated promotions | Each `step` promotes without `--hitl` |

`valid` counts tasks with no, one and two valid solves. At the default level of 0.15 a step needs at least three tasks with a difference, all of them won (`minUnanimousTasks`). From 12 tasks, a comparison first solves 10 and may stop early on a clear loss (`SCREEN_TASKS`, `SCREEN_MIN_TASKS` in `src/kernel/compare.ts`).

## Afterwards

`rehearse` exits with 1 if a scripted solve strays or the campaign ends on `environment`. When it prints `"the rehearsal went as scripted"`, check the readers as well.

```sh
bun run runs view sim-<what>
bun tools/wri/wri.ts read --log .ana/d2/sim-<what>/log.jsonl
```

To test recovery, end the process with `kill -9` partway and run the same command again (`test/campaign-kill.test.ts`). `bun run runs stop sim-<what> [--yes]` lists and releases what it left behind. To test a reader, script the case it should report. For example, `--held fail:pass` must show `SET ASIDE BY SIDE` and `READING MOVES WITH THE SET-ASIDE`.
