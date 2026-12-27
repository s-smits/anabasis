import { afterAll, describe, expect, it } from "bun:test";
import {
  assertContainedNoSymlink,
  chmodSync,
  closeSync,
  containsPath,
  existsSync,
  hasSymlinkInTree,
  lockExclusiveSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  posixContainsPath,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  withAsyncFileLock,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import {
  capturedExecPath,
  capturedSpawn,
  errorCode,
  processAnswers,
  runtimeProcess,
} from "../src/meta/process.ts";
import { dirname, join, sep } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue, sameJsonValue, sha256, sha256OfFile } from "../src/meta/digest.ts";
import { isObject, type JsonValue, keyIfDefined, keyIfNotNull, keysIf } from "../src/meta/json-shape.ts";
import { byFrequency, hasText, textOr } from "../src/meta/text.ts";
import {
  createLineReader,
  interruptAndReapProcessGroup,
  killProcessGroup,
  pooled,
  processGroupExists,
  raceTimed,
  runCaptured,
  runSync,
  runTextOrThrow,
  runTextSyncOrThrow,
  sshOptions,
  terminateAndReapProcessGroupId,
  zeroExitText,
} from "../src/meta/subprocess.ts";
import { leftAlive } from "./helpers/processes.ts";

it("cancels a toolchain setup even if the file lock becomes available during the wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ana-lock-"));
  const file = join(dir, "lock");
  const stop = new AbortController();
  const fd = openSync(file, "a");
  try {
    lockExclusiveSync(fd);
    const waiting = withAsyncFileLock(file, () => Promise.resolve("entered"), { signal: stop.signal });
    const late = withAsyncFileLock(file, () => Promise.resolve("entered"), { deadlineMs: Date.now() + 5 });
    await expect(late).rejects.toThrow("timed out waiting for file lock");
    stop.abort();
    closeSync(fd);
    await expect(waiting).rejects.toThrow("aborted while waiting for file lock");
    const deadlineMs = Date.now() + 5000;
    expect(await withAsyncFileLock(file, () => Promise.resolve("entered"), { deadlineMs })).toBe("entered");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("path containment", () => {
  it("contains host paths at a separator boundary, including roots with a trailing separator", () => {
    const root = sep === "/" ? "/campaign/epoch" : String.raw`C:\campaign\epoch`;
    expect(containsPath(root, root)).toBe(true);
    expect(containsPath(`${root}${sep}nested`, root)).toBe(true);
    expect(containsPath(`${root}${sep}nested`, `${root}${sep}`)).toBe(true);
    expect(containsPath(`${root}-sibling`, root)).toBe(false);
    expect(() => assertContainedNoSymlink(root, dirname(root))).toThrow("outside");
  });

  it("keeps POSIX profile paths separate from host or backslash spelling", () => {
    expect(posixContainsPath("/tmp", "/")).toBe(true);
    expect(posixContainsPath("/tmp/nested", "/tmp/")).toBe(true);
    expect(posixContainsPath("/tmp-sibling", "/tmp")).toBe(false);
    expect(posixContainsPath(String.raw`/tmp\nested`, "/tmp")).toBe(false);
  });
});

describe("owned runtime value types", () => {
  it("accepts only a string error code", () => {
    expect(errorCode(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe("ENOENT");
    expect(errorCode(Object.assign(new Error("bad"), { code: 2 }))).toBeUndefined();
    expect(errorCode({ code: "ENOENT" })).toBeUndefined();
  });
});

describe("isObject", () => {
  it("excludes null while admitting every other object", () => {
    for (const value of [null, undefined, "", 0]) expect(isObject(value)).toBe(false);
    for (const value of [{}, [], new Date(0)]) expect(isObject(value)).toBe(true);
  });
});

describe("stable JSON identity", () => {
  it("reads a file again while it is being rewritten within one tick of the clock", () => {
    const file = join(tmpdir(), `ana-racy-${crypto.randomUUID()}`);
    for (let at = 100; at < 400; at += 1) {
      writeFileSync(file, String(at));
      expect(sha256OfFile(file)).toBe(sha256(String(at)));
    }
    rmSync(file);
  });

  it("puts the largest group first, and equal ones by name", () => {
    expect(byFrequency("cbbaccd".split(""), String).map(([key]) => key)).toEqual(["c", "b", "a", "d"]);
  });

  it("ignores object insertion order while retaining array order", () => {
    const left = { z: { beta: 2, alpha: 1 }, a: ["first", "second"] };
    const right = { a: ["first", "second"], z: { alpha: 1, beta: 2 } };
    expect(hashJsonValue(left)).toBe(sha256('{"a":["first","second"],"z":{"alpha":1,"beta":2}}'));
    expect(hashJsonValue(left)).toBe(hashJsonValue(right));
    expect(sameJsonValue(left, right)).toBe(true);
    expect(sameJsonValue(left, { ...right, a: ["second", "first"] })).toBe(false);
    expect(sameJsonValue({ a: undefined, b: 1, c: [true, null] }, { b: 1, c: [true, null] })).toBe(true);
    expect(sameJsonValue(undefined, null)).toBe(true);
    expect(requireJsonValue(left)).toBe(left);
    expect(() => requireJsonValue({ a: undefined })).toThrow(/not plain finite JSON/u);
  });

  it("rejects values whose JSON identity would be lossy or surprising", () => {
    const cyclic: Record<string, JsonValue> = {};
    cyclic.self = cyclic;
    const withGetter = {
      get x() {
        return 1;
      },
    };
    const withSymbol = { [Symbol("k")]: 1 };
    const withNonEnum = Object.defineProperty({}, "hidden", { value: 1, enumerable: false });
    const weirdArray = Object.assign([1, 2], { extra: 3 });
    class SubArray extends Array<number> {}
    const subArray = SubArray.from([1, 2]);
    const nullProtoArray: unknown = Object.setPrototypeOf([1, 2], null);
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(0),
      new Map(),
      cyclic,
      withGetter,
      withSymbol,
      withNonEnum,
      weirdArray,
      subArray,
      nullProtoArray,
    ]) {
      expect(() => sameJsonValue(value, null)).toThrow(/not stable finite JSON/u);
      expect(() => hashJsonValue(value)).toThrow(/not stable finite JSON/u);
    }
  });
});

describe("keyIfDefined", () => {
  it("omits undefined while keeping null, empty string, zero and false", () => {
    const spread = { a: 1, ...keyIfDefined("b", undefined) };
    expect(Object.hasOwn(spread, "b")).toBe(false);
    expect(Object.keys(spread)).toEqual(["a"]);
    for (const value of [null, "", 0, false]) {
      const kept: unknown = keyIfDefined("b", value);
      expect(kept).toEqual({ b: value });
    }
  });
});

describe("keyIfNotNull", () => {
  it("omits both spellings of absence at a JSON boundary", () => {
    for (const value of [null, undefined]) expect(Object.keys(keyIfNotNull("b", value))).toEqual([]);
  });
});

describe("keysIf", () => {
  it("does not run the callback when the condition is false", () => {
    let calls = 0;
    const keys = () => {
      calls += 1;
      return { b: 1 };
    };
    expect({ a: 1, ...keysIf(false, keys) }).toEqual({ a: 1 });
    expect(calls).toBe(0);
    expect({ a: 1, ...keysIf(true, keys) }).toEqual({ a: 1, b: 1 });
    expect(calls).toBe(1);
  });
});

describe("hasText", () => {
  it("reads exactly as the truthiness test it replaced, and narrows", () => {
    for (const value of [undefined, null, ""]) expect(hasText(value)).toBe(false);
    for (const value of ["x", " ", "0", "false"]) expect(hasText(value)).toBe(true);
    expect(textOr(" ", "fallback")).toBe(" ");
    expect(textOr("", "fallback")).toBe("fallback");
    expect(textOr(undefined, "fallback")).toBe("fallback");
  });
});

describe("warn", () => {
  const written = (terminal: boolean, env: Record<string, string> = {}) =>
    Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { warn } from "./src/meta/process.ts"; process.stderr.isTTY = ${String(terminal)}; warn("one host is silent");`,
      ],
      { cwd: join(import.meta.dir, ".."), env },
    ).stderr.toString();

  it("is yellow on a terminal, and plain in a pipe or where NO_COLOR is set", () => {
    expect(written(true)).toBe("\u001B[33mone host is silent\u001B[39m\n");
    expect(written(false)).toBe("one host is silent\n");
    expect(written(true, { NO_COLOR: "1" })).toBe("one host is silent\n");
  });
});

describe("runCaptured", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ana-captured-"));
  const leftover = join(scratch, "pids");
  afterAll(() => {
    if (existsSync(leftover)) {
      for (const pid of readFileSync(leftover, "utf8").split("\n").filter(Boolean).map(Number)) {
        if (processAnswers(pid)) runtimeProcess.kill(pid, "SIGKILL");
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  it("preserves the host's interrupt handlers across overlapping and failed spawns", async () => {
    const handlers = () =>
      (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => runtimeProcess.listeners(signal));
    const before = handlers();
    const first = runCaptured(["/bin/echo", "one"]);
    const active = handlers();
    expect(active).not.toEqual(before);
    const missing = runCaptured([join(scratch, "absent")]);
    expect(handlers()).toEqual(active);
    const second = runCaptured(["/bin/echo", "two"]);
    expect(handlers()).toEqual(active);
    const [one, two, failed] = await Promise.all([first, second, missing]);
    expect([one.exitCode, two.exitCode]).toEqual([0, 0]);
    expect(failed.exitCode).toBeNull();
    expect(failed.stderr).not.toBe("");
    expect(handlers()).toEqual(before);
  });

  it("keeps stdout only from successful commands across capture modes", async () => {
    const cmd = (code: number) => ["/bin/sh", "-c", `echo answer; exit ${String(code)}`];
    expect(zeroExitText(runSync(cmd(0)))).toBe("answer");
    expect(zeroExitText(runSync(cmd(3)))).toBeNull();
    expect(await runTextOrThrow(cmd(0))).toBe(runTextSyncOrThrow(cmd(0)));
    expect(() => runTextSyncOrThrow(cmd(3))).toThrow();
    await expect(runTextOrThrow(cmd(3))).rejects.toThrow();
    for (const [argv, maxBuffer, told] of [
      [cmd(3), undefined, "exited 3"],
      [["/bin/sh", "-c", "kill -KILL $$"], undefined, "SIGKILL"],
      [[join(scratch, "absent")], undefined, "not start"],
      [cmd(0), 7, "7-byte"],
    ] as const) {
      expect(() => runTextSyncOrThrow(argv, { ...keyIfDefined("maxBuffer", maxBuffer) })).toThrow(told);
    }
    expect(runTextSyncOrThrow(cmd(0), { maxBuffer: 8 })).toBe("answer\n");
    expect(runSync(["/bin/sh", "-c", "kill -KILL $$"])).toMatchObject({ exitCode: null, signal: "SIGKILL" });
    expect(await runCaptured(cmd(0), { signal: AbortSignal.abort() })).toMatchObject({ signal: "ABORT" });
    const halves = await runCaptured(["/bin/sh", "-c", String.raw`printf '\303'; sleep 0.1; printf '\251'`]);
    expect(halves.stdout).toBe("é");
  });

  it("reads lines however their bytes arrive, and keeps an unended last line", async () => {
    const wait = { ms: null, signal: null, onAbort: "aborted", onTimeout: "late" };
    const bytes = new TextEncoder().encode("é1\n\nzwei\nrest");
    for (let size = 1; size <= bytes.length; size++) {
      const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, at) =>
        bytes.slice(at * size, (at + 1) * size),
      );
      const arriving = new ReadableStream<Uint8Array>({
        start: (into) => {
          for (const piece of pieces) into.enqueue(piece);
          into.close();
        },
      });
      const reader = createLineReader(arriving, { maxBytes: bytes.length, overflow: "too long" });
      const lines: (string | null)[] = [];
      do lines.push(await reader.nextLine(wait));
      while (lines.at(-1) !== null);
      expect(lines).toEqual(["é1", "", "zwei", "rest", null]);
    }
    const never = raceTimed(new Promise(() => {}), { ...wait, ms: 20, signal: AbortSignal.abort() });
    await expect(never).rejects.toThrow("aborted");
    const reading = (text: string, maxBytes: number) =>
      createLineReader(new Blob([text]).stream(), { maxBytes, overflow: "too long" });
    expect(await reading("four", 4).nextLine(wait)).toBe("four");
    await expect(reading("fives", 4).nextLine(wait)).rejects.toThrow("too long");
    expect(await reading("four", 4).nextLine({ ...wait, signal: AbortSignal.abort() })).toBeNull();
  });

  it("runs as many at once as asked, at least one, and starts none after a failure", async () => {
    for (const width of [2, 1, 0, -3, Number.NaN]) {
      let [now, peak] = [0, 0];
      const doubled = await pooled([1, 2, 3, 4], width, async (item) => {
        peak = Math.max(peak, ++now);
        await Bun.sleep(1);
        now -= 1;
        return item * 2;
      });
      expect([width, peak, doubled]).toEqual([width, width === 2 ? 2 : 1, [2, 4, 6, 8]]);
    }
    const started: number[] = [];
    const failing = pooled([1, 2, 3], 1, (item) => {
      started.push(item);
      return Promise.reject(new Error("first"));
    });
    await expect(failing).rejects.toThrow("first");
    expect(started).toEqual([1]);
  });

  it("shares a connection only through a private folder of its own, whose path a socket can hold", () => {
    const before = Bun.env.ANA_TEST_TMPDIR;
    const control = (folder: string) => {
      Bun.env.ANA_TEST_TMPDIR = folder;
      return sshOptions("host").find((option) => option.startsWith("ControlPath="));
    };
    try {
      const short = mkdtempSync("/tmp/ana-ssh-");
      const own = join(short, `ana-ssh-${String(runtimeProcess.getuid?.())}`);
      const socket = control(short)?.slice("ControlPath=".length) ?? "";
      expect(dirname(socket)).toBe(own);
      expect(statSync(own).mode & 0o777).toBe(0o700);
      const longest = 86 - socket.length;
      for (const [length, shared] of [
        [longest, true],
        [longest + 1, false],
      ] as const) {
        const folder = join(short, "x".repeat(length - 1));
        mkdirSync(folder);
        expect([length, control(folder) !== "ControlPath=none"]).toEqual([length, shared]);
      }
      chmodSync(own, 0o755);
      expect(() => control(short)).toThrow("private");
      rmSync(own, { recursive: true });
      mkdirSync(join(short, "real"), { mode: 0o700 });
      symlinkSync("real", own);
      expect([own, short, join(short, "real"), join(short, "none")].map(hasSymlinkInTree)).toEqual([
        true,
        true,
        false,
        false,
      ]);
      expect(() => control(short)).toThrow("private");
      rmSync(short, { recursive: true });
    } finally {
      if (before === undefined) delete Bun.env.ANA_TEST_TMPDIR;
      else Bun.env.ANA_TEST_TMPDIR = before;
    }
  });

  it("returns soon after its child exits while a grandchild outside its group still holds both pipes", async () => {
    const started = performance.now();
    const result = await runCaptured([
      capturedExecPath,
      "-e",
      `const { pid } = Bun.spawn(["sleep", "30"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
      require("node:fs").appendFileSync(${JSON.stringify(leftover)}, String(pid) + "\\n");
      console.log("out");
      console.error("err");
      process.exit(3);`,
    ]);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(result).toEqual({ exitCode: 3, signal: null, stdout: "out\n", stderr: "err\n" });
  });

  it("returns immediately on normal exit, ends with its child, and cuts a chatty grandchild", async () => {
    const fast = await runCaptured(["/bin/echo", "fast"]);
    expect(fast).toEqual({ exitCode: 0, signal: null, stdout: "fast\n", stderr: "" });
    const late = await runCaptured(["/bin/sh", "-c", "echo now; (sleep 0.2; echo late) & exit 0"]);
    expect(late).toEqual({ exitCode: 0, signal: null, stdout: "now\n", stderr: "" });
    const started = performance.now();
    const chatty = await runCaptured([
      "/bin/sh",
      "-c",
      `(i=0; while [ $i -lt 40 ]; do echo x; sleep 0.25; i=$((i+1)); done) & echo $! >> ${leftover}; exit 0`,
    ]);
    expect(performance.now() - started).toBeLessThan(4000);
    expect(chatty.exitCode).toBe(0);
    expect(chatty.stdout.split("\n").filter((line) => line === "x").length).toBeLessThan(20);
  });
});

describe("runCaptured's process group", () => {
  const root = mkdtempSync(join(tmpdir(), "ana-captured-group-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let seed = 11;
  const pick = (n: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % n;
  };
  const pidsOf = (name: string) => {
    const file = join(root, `${name}.pids`);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];
  };
  const tree = (name: string, depth: number, isRoot: boolean): string => {
    const count = isRoot ? 1 + pick(2) : depth === 0 ? 0 : pick(3);
    const kids = Array.from({ length: count }, (_, k) => tree(`${name}-${String(k)}`, depth - 1, false));
    const file = join(root, `${name}.sh`);
    const lines = [
      pick(3) === 0 ? "trap '' TERM" : "",
      `echo $$ >> ${join(root, `${name.split("-")[0] ?? name}.pids`)}`,
      ...kids.map((kid) => `/bin/sh ${kid} &`),
      "echo up",
      isRoot ? "exit 0" : "exec /bin/sleep 30",
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  };
  const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

  it("reaps every seeded tree it started, held pipes and ignored SIGTERM included, and no neighbour", async () => {
    const neighbour = capturedSpawn(["/bin/sleep", "30"], { ...quiet, detached: true });
    const sibling = capturedSpawn(["/bin/sleep", "30"], quiet);
    try {
      const names = Array.from({ length: 8 }, (_, k) => `t${String(k)}`);
      const started = performance.now();
      const results = await Promise.all(names.map((name) => runCaptured(["/bin/sh", tree(name, 2, true)])));
      expect(performance.now() - started).toBeLessThan(15_000);
      expect(results.map(({ exitCode }) => exitCode)).toEqual(names.map(() => 0));
      const pids = names.flatMap(pidsOf);
      expect(pids.length).toBeGreaterThan(names.length);
      expect(pids.filter(processAnswers)).toEqual([]);
      expect([neighbour.pid, sibling.pid].map(processAnswers)).toEqual([true, true]);
    } finally {
      neighbour.kill("SIGKILL");
      sibling.kill("SIGKILL");
    }
  }, 20_000);

  const host = (name: string, mode: "default" | "handled" | "early") => {
    const pids = join(root, `${name}.pids`);
    const shell = join(root, `${name}.sh`);
    writeFileSync(
      shell,
      mode === "early"
        ? `echo $$ >> ${pids}\nkill -TERM "$1"\nexec /bin/sleep 30\n`
        : `i=0; while [ $i -lt 8 ]; do /bin/sleep 30 & echo $! >> ${pids}; i=$((i+1)); done\necho $$ >> ${pids}\nexec /bin/sleep 30\n`,
    );
    const script = join(root, `${name}.ts`);
    const subprocess = join(import.meta.dir, "..", "src", "meta", "subprocess.ts");
    const own =
      mode === "handled" ? `process.on("SIGTERM", () => setTimeout(() => process.exit(7), 100));\n` : "";
    writeFileSync(
      script,
      `import { runCaptured } from ${JSON.stringify(subprocess)};\n${own}await runCaptured(["/bin/sh", ${JSON.stringify(shell)}, String(process.pid)]);\n`,
    );
    return { script, pids: () => pidsOf(name) };
  };

  it("passes an interrupt on to the whole group, and dies of it unless its host handles the signal", async () => {
    const cases = [
      ["SIGINT", "default"],
      ["SIGTERM", "default"],
      ["SIGHUP", "default"],
      ["SIGTERM", "handled"],
      ["SIGTERM", "early"],
    ] as const;
    const outcomes = await Promise.all(
      cases.map(async ([signal, mode], k) => {
        const { script, pids } = host(`h${String(k)}`, mode);
        const parent = capturedSpawn([process.execPath, script], quiet);
        try {
          if (mode !== "early") {
            for (let waited = 0; waited < 10_000 && pids().length < 9; waited += 20) await Bun.sleep(20);
            parent.kill(signal);
          }
          await parent.exited;
          return {
            ended: parent.signalCode ?? parent.exitCode,
            left: await leftAlive(pids()),
            seen: pids().length,
          };
        } finally {
          for (const pid of pids().filter(processAnswers)) runtimeProcess.kill(pid, "SIGKILL");
        }
      }),
    );
    expect(outcomes).toEqual(
      cases.map(([signal, mode]) => ({
        ended: mode === "handled" ? 7 : signal,
        left: [],
        seen: mode === "early" ? 1 : 9,
      })),
    );
  }, 20_000);

  it("finishes an abort even when the child ignores termination", async () => {
    const controller = new AbortController();
    const running = runCaptured(
      ["/bin/sh", "-c", 'trap "" TERM; echo $$ > "$1"; exec /bin/sleep 3', "child", join(root, "abort.pids")],
      { signal: controller.signal },
    );
    for (let n = 0; n < 200 && pidsOf("abort").length === 0; n++) await Bun.sleep(10);
    controller.abort();
    const result = await running;
    expect(pidsOf("abort")).toHaveLength(1);
    expect(result.signal).toBe("SIGKILL");
    expect(pidsOf("abort").filter(processAnswers)).toEqual([]);
  });

  it("killProcessGroup and interruptAndReapProcessGroup tear down detached process groups safely", async () => {
    const child = capturedSpawn(["/bin/sleep", "30"], { ...quiet, detached: true });
    try {
      expect(processAnswers(child.pid)).toBe(true);
      killProcessGroup(child, "SIGKILL");
      await child.exited;
      expect(await leftAlive([child.pid])).toEqual([]);
      expect(() => killProcessGroup(child, "SIGKILL")).not.toThrow();
    } finally {
      killProcessGroup(child, "SIGKILL");
    }

    const child2 = capturedSpawn(["/bin/sleep", "30"], { ...quiet, detached: true });
    try {
      expect(await interruptAndReapProcessGroup(child2, 200)).toBe(true);
      expect(await leftAlive([child2.pid])).toEqual([]);
    } finally {
      killProcessGroup(child2, "SIGKILL");
    }

    const tidy = capturedSpawn(
      ["/bin/sh", "-c", "trap 'exit 5' TERM; echo up; while :; do sleep 0.01; done"],
      { ...quiet, stdout: "pipe", detached: true },
    );
    await tidy.stdout.getReader().read();
    expect(processGroupExists(tidy.pid)).toBe(true);
    expect(await terminateAndReapProcessGroupId(tidy.pid)).toBe(true);
    expect(await tidy.exited).toBe(5);
    expect([tidy.pid, 1, 0, -1, 1.5].map(processGroupExists)).toEqual([false, false, false, false, false]);
  });
});
