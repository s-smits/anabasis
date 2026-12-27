# ADR 0008: Referee agreement bars, answer submission, and runtime primitives

## Status

Accepted

## Context

Rejection adjudication, solver answer submission, and shared runtime utilities (`src/meta/`) each carry non-obvious invariants that protect evaluation accuracy, prevent cross-platform drift, and keep host-side tooling reliable.

## Decisions

1. **Referee agreement bars and pass-soundness denominator (`src/audit/agreement.ts`)**
   - A rejection is counted as voided by any ruling other than `solver-fail` (both `check-defect` and `unclear`), because `unclear` sets its task aside identically to `check-defect`. Counting `unclear` as voided keeps the Auditor from lowering the voided rate by ruling real failures `unclear`.
   - `clears` requires at least `LEAST_LABELS = 30` labelled failures with `LEAST_DEFECTS = 8` check defects among them, since a set without defects cannot prove that defects are caught. `unclearReport` emits a non-gating advisory when more than 1/4 (`UNCLEAR_SOLVER_FAIL`) of `unclear` rulings are hand-labelled `solver-fail`.
   - `passAgreement` computes the wrong-pass rate over decided passes (`sound + wrong`), requiring at least `LEAST_PASS_LABELS = 20` decided passes and at most 1/10 wrong so `unclear` passes neither inflate sample size nor dilute the wrong-pass rate.

2. **File-based answer submission and head-tail result spilling (`src/tools/answer.ts`)**
   - Solvers write their files and invoke `submit`, which reads the deliverables through the seat's walled `ExecutionEnv`, so no program of the harness takes part in the capture. Older exams also ask for an `answer.json`.
   - `submit` checks only file limits and, in older exams, JSON syntax and the contract schema (`answerFormat`), revealing nothing hidden; refused submits are uncounted.
   - Seat tool outputs exceeding `RESULT` (~50 KiB / 2,000 lines) spill in full to a uniquely created `.log` file inside the seat's `TMPDIR` (unlinking before exclusive write so a seat-planted symlink cannot redirect host writes) and return a 3:1 head-and-tail excerpt so trailing error summaries remain visible without an extra `read` call.
   - Image reads share one lazy Photon worker across seats so BMP and oversized images are converted/resized identically to pi's coding agent.

3. **Deterministic encoding, prototype safety, and captured globals (`src/meta/`)**
   - `compareCodeUnits` (`src/meta/digest.ts`) sorts keys by UTF-16 code unit rather than locale collation so persisted digests match across hosts. `hashJsonValue` omits `undefined` object fields, so adding an optional field keeps older digests. `requireJsonValue` rejects non-JSON values (functions, symbols) explicitly rather than letting `JSON.stringify` drop them silently.
   - `lockJsonGlobals` (`src/meta/json-runtime.ts`) freezes the `JSON` object graph inside generated-code child processes before importing user/exam code; `capturedExecPath` (`src/meta/process.ts`) and bound `processKill` (`src/meta/subprocess.ts`) capture host globals at controller load.
   - `JSON_PATH_TOKEN` (`src/meta/json-runtime.ts`) accepts quoted bracket keys (`['main.cpp']`) and normalises them as whole tokens so file-map keys containing dots do not split path resolution.
   - `activeDeveloperBinDirs` (`src/meta/darwin.ts`) resolves Apple developer tools directly on Darwin to bypass `/usr/bin/git` and `/usr/bin/otool` `xcrun` shims.
   - `sshOptions` (`src/meta/subprocess.ts`) omits `ControlPath` when the socket path would exceed macOS's 104-byte Unix domain socket limit (accounting for ssh's 17-byte temporary suffix).
   - `pooled` (`src/meta/subprocess.ts`) runs a shared-iterator work-stealing pool rather than fixed waves so fast solves do not sit idle behind multi-hour stragglers, clamping invalid widths to at least 1 worker.
   - `killProcessGroupId` (`src/meta/subprocess.ts`) signals the process group first and falls back to the PID alone for wrapper children (such as Bubblewrap's init) that do not lead a group.
   - `interruptAndReapProcessGroup` sends `SIGTERM` to the leader first for `graceMs` so coordinators can shut down workers cleanly before group-wide `SIGKILL`.
