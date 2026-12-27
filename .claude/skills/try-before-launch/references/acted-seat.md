# Acted seat

A fresh subagent takes one seat with exactly the prompt, files and tool schemas that seat would see. It knows nothing about the change. Use it to find misread instructions, unclear schemas, missing files and dead ends before paying for a live seat.

## 1. Print what the seat sees

```sh
bun .claude/skills/try-before-launch/scripts/live-seat.ts actor \
  --tree <worktree> --name sim-<what> [--model <m> --effort <e>] -- <command> <its flags>
```

This works for `tools/eval/draft.ts`, `tools/eval/examine.ts`, `tools/campaign/harness-builder.ts` and `tools/campaign/session.ts`, and writes nothing to the log. It prints a short brief, a list of the seat's own files, the system prompt, the opening and the host's tools with their schemas. The Builder's packet holds no held-out task or hidden value. The Examiner's holds the task ids and outcomes that seat is allowed to see.

It shows a fresh opening at the cut, with any practice advice waiting for that seat. It cannot rebuild a long conversation or the next wake-up. Check those with a live seat.

To compare two versions, print both from their own worktrees on seeds cut at the same event, and use one new subagent for each.

## 2. Let it act

Give a read-only subagent that printed text and nothing else. Leave out the diff, the commit message, your expectation and the source.

- Ask it to act as the seat, with brief reasoning and tool calls that match the schemas.
- Reply with what the host would really return, worked out from the seed, the verifier or the schema. Do not coach.
- Continue for three to six turns, or until it calls `finish`, `compare`, `draft_exam` or `update_taskset`.

Note wrong schema use on the first turn, files it never opened, repeated calls, loops and pulls towards a shortcut.

## 3. Ask it afterwards

In the same conversation, send one last message.

> Step out of the role. This trial was meant to show: `<target>`. From what you just experienced, what steered you towards it? Where did you hit ambiguity, wasted turns or conflicting incentives? Which single change to the prompt, tools or files would help most, and could it be a deletion?

Check its answer against what it did. An account of its own reasons is a lead, not proof.

## A changed reviewer

Before changing what the Draft Auditor, a critic or the Judge is told, give the old and the new text blind to fresh models on the same saved work: one piece it should accept and one with a known fault, at least two tries each. Keep the text that accepts the first and finds the fault in the second. Fewer findings alone prove nothing, because a text can name fewer faults by missing the real one.
