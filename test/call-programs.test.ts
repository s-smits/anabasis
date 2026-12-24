import { expect, it } from "bun:test";
import { callPrograms, summarizeSolvePrograms } from "../src/kernel/call-programs.ts";

it("attributes shell calls to the same domain tool as direct calls", () => {
  const cli = (command: string) => callPrograms({ tool: "bash", args: { command } });
  expect(cli("ana-tool inspect --path data.csv")).toEqual(callPrograms({ tool: "inspect", args: {} }));
  expect(cli("ana-tool inspect --help").helpOnly).toEqual(["inspect"]);
  expect(cli("ana-tool --help").programs).toEqual([]);
});

it("names the programs of a shell command, and which only showed help, were interpreted or did not ship", () => {
  const start = performance.now();
  const none = { helpOnly: [], interpreted: [], unshipped: [], compound: false, unattributed: 0 };
  const compound = true;
  for (const [command, programs, more = {}] of [
    ['"/Users/someone/Library/Application Support/tool" --version', [], { unattributed: 1 }],
    [`${"results_by_configuration_name".repeat(4)}[0]=x`, [], { unattributed: 1 }],
    ["'' boot", [], { unattributed: 1 }],
    ['"" boot', [], { unattributed: 1 }],
    ['"boot" x', [], { unattributed: 1 }],
    ["7 x", [], { unattributed: 1 }],
    ["7z x", ["7z"]],
    ["boot;", ["boot"]],
    ["boot 'a b", ["boot"]],
    ["boot 'a;b' '' && check", ["boot", "check"], { compound }],
    ["b\\oot \\; x", ["boot"]],
    ["boot $HOME/x", ["boot"]],
    ["boot $(check x)", ["boot", "check"], { compound }],
    ["$(check x)", ["check"]],
    ["boot &>log", ["boot"]],
    ["boot >&2 x", ["boot"]],
    ["boot 2>&1 | check", ["boot", "check"], { compound }],
    ["> log boot --help", ["boot"], { helpOnly: ["boot"] }],
    ["2>log boot", ["boot"]],
    ["> '>' boot", ["boot"]],
    ["A=1 boot", ["boot"]],
    ["if boot; then check; fi", ["boot", "check"], { compound }],
    ["env", []],
    ["cd /missing && boot run", ["boot"], { compound }],
    ["command -v boot", []],
    ["command -p boot", ["boot"]],
    ["nice -v boot", ["boot"]],
    ["nice -k boot", ["boot"]],
    ["time 7z x", ["7z"]],
    ["timeout -v 30 boot", ["boot"]],
    ["timeout -k 5 30 boot", ["boot"]],
    ["timeout -k 5 boot", ["boot"]],
    ['timeout -s TERM 30 "${HOME}/.toolchain/bin/boot" data.csv', ["boot"]],
    ["boot --help -- x", ["boot"], { helpOnly: ["boot"] }],
    ["boot --help && boot run data.csv && boot -- --help", ["boot", "boot", "boot"], { compound }],
    ["/usr/bin/boot x", ["boot"]],
    ["./boot x", ["boot"], { interpreted: ["./boot"], unshipped: ["boot"] }],
    ["tools/boot x", ["boot"], { interpreted: ["tools/boot"], unshipped: ["boot"] }],
    [".toolchain/bin/boot x", ["boot"]],
    ["python3 -m", ["python3"], { interpreted: ["python3"] }],
    ["python3 -m foo", ["foo"], { interpreted: ["python3"], unshipped: ["foo"] }],
    ["python3 --help", ["python3"], { helpOnly: ["python3"] }],
    ["python3 -c 'print(1)'", ["python3"], { interpreted: ["python3"] }],
    ["node -e 'x()'", ["node"], { interpreted: ["node"] }],
    ["python3 -m foo a b", ["foo"], { interpreted: ["python3"], unshipped: ["foo"] }],
    ["python3 -m foo --help a b", ["foo"], { helpOnly: ["foo"], unshipped: ["foo"] }],
    ["python3 -- a.py", ["a.py"], { interpreted: ["a.py"], unshipped: ["a.py"] }],
    ["python3 -- run a.csv", ["run"], { interpreted: ["run"], unshipped: ["run"] }],
    ["bun run a.ts --help", ["a.ts"], { helpOnly: ["a.ts"], unshipped: ["a.ts"] }],
    ["bun --help a.ts", ["a.ts"], { interpreted: ["a.ts"], unshipped: ["a.ts"] }],
    ["python3 .toolchain/bin/foo.py -c x", ["foo.py"], { interpreted: [".toolchain/bin/foo.py"] }],
    ["bash .toolchain/bin/check", ["check"], { interpreted: [".toolchain/bin/check"] }],
    ["sh -e ./run.sh", ["run.sh"], { interpreted: ["./run.sh"], unshipped: ["run.sh"] }],
    ["bash run.sh 'boot x'", ["run.sh"], { interpreted: ["run.sh"], unshipped: ["run.sh"] }],
    ["bash 'my dir/run.sh'", ["bash"], { interpreted: ["my dir/run.sh"], unshipped: ["bash"] }],
    ["bash 1", ["bash"], { interpreted: ["1"], unshipped: ["bash"] }],
    ["bash -c boot", ["boot"]],
    ["bash -c 'boot && check'", ["boot", "check"], { compound }],
    ["bash -c '\"my tool\" x'", [], { compound }],
    ['sh -c "b\\oot \\"a;b\\""', ["boot"]],
    ["one --help && sh -c 'two -h' && command -v x", ["one", "two"], { helpOnly: ["one", "two"], compound }],
  ] as const) {
    const found = callPrograms({ tool: "bash", args: { command } });
    expect([command, found]).toEqual([command, { ...none, programs, ...more }]);
  }
  expect(callPrograms({ tool: "bash", args: {} })).toEqual({ ...none, programs: [], unattributed: 1 });
  expect(
    summarizeSolvePrograms(
      [
        { tool: "bash", args: { command: "boot run" }, isError: true },
        { tool: "bash", args: { command: "cd /missing && ws-profile data/" }, isError: true },
        { tool: "bash", args: { command: '"$BAD" && boot run' }, isError: true },
        { tool: "bash", args: { command: "./boot run" }, isError: true },
        { tool: "bash", args: { command: "python3 -m boot" }, isError: true },
        { tool: "bash", args: { command: "ws-profile data/ && python3 broken.py" }, isError: true },
        { tool: "bash", args: { command: "extra-est --help" }, isError: true },
        { tool: "bash", args: { command: "boot --help" }, isError: true },
      ],
      ["boot", "ws-profile", "extra-est", "unused"],
    ),
  ).toEqual([
    { name: "boot", substantiveCalls: 2, helpCalls: 1, failedCalls: 1, ambiguousFailedCalls: 1 },
    { name: "ws-profile", substantiveCalls: 2, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 2 },
    { name: "extra-est", substantiveCalls: 0, helpCalls: 1, failedCalls: 0, ambiguousFailedCalls: 0 },
    { name: "unused", substantiveCalls: 0, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 0 },
  ]);
  expect(performance.now() - start).toBeLessThan(200);
});
