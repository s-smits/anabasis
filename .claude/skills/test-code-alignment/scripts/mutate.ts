import { runCommand } from "#skills/main/cli.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { join, resolve } from "#src/meta/path.ts";
import { barredFrom, boxOnly } from "./box.ts";
import { type Fault, faultsOf } from "./faults.ts";
import { batchFor, drain, markers, markStale, onFrozenTree, type Place, type Round } from "./fleet.ts";
import { type Candidate, openMarks } from "./marks.ts";
import { answeredIn, type Fact, folderOf, openNotebook, versionsOf } from "./notebook.ts";
import { cleanCopy } from "./runner.ts";
import { changedLines, filesInScope } from "./scope.ts";
import type { Answer } from "./serve.ts";
import { refusedByTypes, TYPES } from "./types.ts";

type State = "caught" | "answered" | "missed" | "lost" | "waiting";
type Book = ReturnType<typeof openBook>;

const USAGE = [
  "usage: mutate.ts sweep <tree> [path]... [--diff <base>] [--exclude <host>]... [--until <time>]",
  "       mutate.ts status <tree> [path]... [--diff <base>]",
].join("\n");
const [TRIES, TYPE_COPIES, SAY_MS] = [3, 2, 60_000];
const [DENSE_FUNCTION, DENSE_FILE, MOST_EACH] = [5, 10, 60];

const placeOf = ({ file, fn }: Fault) => `${file}\0${fn}`;

function openBook(tree: string, home: string, paths: readonly string[], diff: string | null) {
  const lines = diff === null ? null : changedLines(tree, diff);
  const files = filesInScope(tree, paths);
  const faults = files.flatMap((file) => {
    if (lines !== null && !lines.has(file)) return [];
    const changed = lines?.get(file);
    return faultsOf(tree, file).filter(({ line }) => changed === undefined || changed.has(line));
  });
  const versions = versionsOf(tree);
  const marks = openMarks(tree, home, files, versions);
  const notebook = openNotebook(folderOf(home), marks.msOf);
  const answered = answeredIn(tree);
  const typed = existsSync(join(tree, "tsconfig.json"));
  const holds = (seen: ReadonlySet<string> | undefined, test: string, { file }: Fault) =>
    seen?.has(versions.of(test, file)) === true;
  const isCaught = (fault: Fault) =>
    [...notebook.of(fault).caught].some(([test, seen]) => holds(seen, test, fault));
  const left = (fault: Fault): Candidate[] => {
    const { passed } = notebook.of(fault);
    const near = marks.candidates(fault.file, fault.fn);
    const useful = near.filter(({ test }) => lines !== null || !notebook.isPasserBy(fault.file, test));
    return (useful.length > 0 ? useful : near).filter(({ test }) => !holds(passed.get(test), test, fault));
  };
  const untyped = (fault: Fault) => typed && !holds(notebook.of(fault).passed.get(TYPES), TYPES, fault);
  const stateOf = (fault: Fault): State => {
    if (isCaught(fault)) return "caught";
    if (answered.has(fault.id)) return "answered";
    if (untyped(fault) || left(fault).length > 0) return "waiting";
    return notebook.of(fault).caught.size > 0 ? "lost" : "missed";
  };
  return { tree, faults, versions, marks, notebook, answered, isCaught, left, untyped, stateOf };
}

function tell(book: Book): number {
  const states = book.faults.map((fault) => ({ fault, state: book.stateOf(fault) }));
  const open = states.filter(({ state }) => state !== "caught" && state !== "answered");
  const inFile = Map.groupBy(open, ({ fault }) => fault.file);
  for (const [key, all] of Map.groupBy(open, ({ fault }) => placeOf(fault))) {
    const [file = "", fn = ""] = key.split("\0");
    const unnoticed = all.filter(({ state }) => state !== "waiting").length;
    const dense =
      unnoticed >= DENSE_FUNCTION || (unnoticed > 0 && (inFile.get(file)?.length ?? 0) >= DENSE_FILE);
    const unentered = unnoticed === 0 || book.marks.entered(file, fn) ? "" : ", which no test enters";
    console.log(`\n${file} ${fn}${unentered}${dense ? ": simplify this before adding a test" : ""}`);
    for (const { fault, state } of all) {
      const { caught, stuck } = book.notebook.of(fault);
      const why =
        state === "lost"
          ? ` (${[...caught.keys()][0] ?? ""} noticed it before)`
          : stuck === undefined
            ? ""
            : ` (${stuck})`;
      console.log(`  ${String(fault.line)}  ${state}  [${fault.label}]  ${fault.source.slice(0, 110)}${why}`);
    }
  }
  const count = (wanted: State) => states.filter(({ state }) => state === wanted).length;
  for (const { id } of book.faults.filter((one) => book.answered.has(one.id) && book.isCaught(one)))
    console.log(`\n${id} has an answer, but a test catches it now: remove the row`);
  console.log(
    `\n${String(states.length)} faults: ${(["caught", "answered", "missed", "lost", "waiting"] as const).map((state) => `${String(count(state))} ${state}`).join(", ")}`,
  );
  return open.length;
}

async function checkTypes(book: Book, { side, commit, halted }: Round): Promise<void> {
  const open = book.faults.filter((fault) => book.stateOf(fault) === "waiting" && book.untyped(fault));
  if (open.length === 0) return;
  const copies = Array.from({ length: TYPE_COPIES }, (_, at) => join(side, `types-${String(at)}`));
  for (const copy of copies) cleanCopy(book.tree, commit, copy);
  const refused = await refusedByTypes(copies, open, halted);
  if (halted()) return;
  book.notebook.add(
    open.map(({ id, code, fn, file }): Fact => {
      const version = book.versions.of(TYPES, file);
      return {
        id,
        code,
        fn,
        ...(refused.has(id) ? { caught: [TYPES, version] } : { passed: { [TYPES]: version } }),
      };
    }),
  );
  console.error(`the types refuse ${String(refused.size)} of ${String(open.length)} open faults`);
}

const keyOf = ({ test, only }: Candidate) => (only === undefined ? test : `${test} -t ${only}`);

function testsAt(book: Book, places: ReadonlySet<Place>, guarded: ReadonlySet<string>) {
  const [tries, unfit] = [new Map<string, number>(), new Map<string, string>()];
  const isUnfit = (place: Place, key: string) => unfit.has(`${place.name}\0${key}`);
  const mayRun = ({ is }: Place, { file }: Fault) => barredFrom(is, file, guarded) === null;
  return {
    mayRun,
    leftAt: (place: Place, fault: Fault): Candidate[] =>
      book
        .left(fault)
        .filter(({ test }) => !isUnfit(place, test) && (tries.get(`${fault.id}\0${test}`) ?? 0) < TRIES)
        .map((one) => (isUnfit(place, keyOf(one)) ? { test: one.test } : one)),
    noteUnread: (place: Place, { id }: Fault, [test, why]: readonly [string, string]) => {
      const tried = (tries.get(`${id}\0${test}`) ?? 0) + 1;
      tries.set(`${id}\0${test}`, tried);
      if (tried === TRIES) console.error(`${id}: no verdict from ${test} on ${place.name}: ${why}`);
    },
    noteUnfit: (place: Place, key: string, why: string) => {
      unfit.set(`${place.name}\0${key}`, why);
      if (!key.includes(" -t "))
        console.error(`${place.name} leaves out ${key}, which fails on sound code: ${why}`);
    },
    reasonFor: (fault: Fault): string => {
      const able = [...places].filter((place) => mayRun(place, fault));
      if (able.length === 0) return barredFrom("bare", fault.file, guarded) ?? "no host takes part";
      const [test = ""] = book.left(fault).map((one) => one.test);
      const why = able.flatMap((place) => unfit.get(`${place.name}\0${test}`) ?? [])[0];
      return why === undefined ? `no verdict from ${test}` : `${test} fails on sound code: ${why}`;
    },
  };
}

function nthInFunction(faults: readonly Fault[]): ReadonlyMap<string, number> {
  const seen = new Map<string, number>();
  return new Map(
    faults.map((fault) => {
      const nth = seen.get(placeOf(fault)) ?? 0;
      seen.set(placeOf(fault), nth + 1);
      return [fault.id, nth] as const;
    }),
  );
}

function faultRound(round: Round, book: Book) {
  const { notebook, versions, marks } = book;
  const guarded = boxOnly(book.tree, [...new Set(book.faults.map(({ file }) => file))]);
  const { mayRun, leftAt, noteUnread, noteUnfit, reasonFor } = testsAt(book, round.places, guarded);
  const [sound, busy, nth] = [new Map<string, Set<string>>(), new Set<Fault>(), nthInFunction(book.faults)];
  const byId = new Map(book.faults.map((fault) => [fault.id, fault]));
  const isScarce = (place: Place, { file }: Fault) =>
    place.is === "box" ? guarded.has(file) : barredFrom("box", file, guarded) !== null;
  const record = (place: Place, { id, passed, caught, by, unread }: Answer) => {
    const fault = byId.get(id);
    if (fault === undefined) return;
    if (unread !== undefined) noteUnread(place, fault, unread);
    if (caught === undefined && passed.length === 0) return;
    const named = caught === undefined ? undefined : versions.namedIn(caught, by);
    notebook.add([
      {
        id,
        code: fault.code,
        fn: fault.fn,
        caught: named === undefined ? undefined : [named, versions.of(named, fault.file)],
        passed: Object.fromEntries(passed.map((test) => [test, versions.of(test, fault.file)])),
      },
    ]);
  };
  let told = Date.now();
  const open = () => book.faults.filter((fault) => !book.isCaught(fault) && !book.answered.has(fault.id));
  return {
    run: (places: ReadonlySet<Place>) =>
      drain<Fault>(round, places, {
        busy,
        wanted: (place) => {
          notebook.refresh();
          if (Date.now() - told > SAY_MS) {
            told = Date.now();
            console.error(
              `${new Date().toISOString().slice(11, 16)}Z  ${String(open().length)} faults uncaught`,
            );
          }
          return open().filter((fault) => mayRun(place, fault) && leftAt(place, fault).length > 0);
        },
        batch: (place, wanted) => {
          const workers = [...round.places].reduce((sum, each) => sum + each.workers, 0);
          const share = Math.ceil((wanted.length * place.workers) / (workers * 2));
          const first = wanted.toSorted(
            (a, b) =>
              Number(isScarce(place, b)) - Number(isScarce(place, a)) ||
              (nth.get(a.id) ?? 0) - (nth.get(b.id) ?? 0),
          );
          const taken = first.slice(0, Math.max(place.workers, Math.min(place.workers * MOST_EACH, share)));
          const faults = taken.map((fault) => {
            const { id, file, start, end, text } = fault;
            const tests = notebook.likeliest(fault, leftAt(place, fault));
            return {
              id,
              file,
              start,
              end,
              text,
              tests: tests.map((one) => ({ ...one, ms: marks.msOf(one.test) })),
            };
          });
          const own = { faults, sound: [...(sound.get(place.name) ?? [])] };
          return { taken, asked: { ...batchFor(round, place), ...own } };
        },
        say: (place, said) => {
          if ("answer" in said) record(place, said.answer);
          else if ("sound" in said)
            sound.set(place.name, (sound.get(place.name) ?? new Set()).add(said.sound));
          else if ("unfit" in said) noteUnfit(place, said.unfit, said.why);
        },
      }),
    explain: () =>
      notebook.add(
        open()
          .filter((fault) => book.left(fault).length > 0)
          .map((fault) => ({ id: fault.id, code: fault.code, fn: fault.fn, stuck: reasonFor(fault) })),
      ),
  };
}

async function sweep(round: Round, home: string, paths: readonly string[], base: string | null) {
  const from = base === null ? null : gitText(home, "rev-parse", "--verify", `${base}^{commit}`);
  const book = openBook(round.tree, home, paths, from);
  const filesOf = (...states: readonly State[]) =>
    new Set(book.faults.filter((fault) => states.includes(book.stateOf(fault))).map(({ file }) => file));
  const [faults, marking] = [faultRound(round, book), markers(round.places)];
  const others = new Set([...round.places].filter((place) => !marking.has(place)));
  const ready = Promise.all([
    checkTypes(book, round),
    markStale(round, book.marks, filesOf("waiting"), false),
  ]);
  await Promise.all([faults.run(others), ready.then(() => faults.run(marking))]);
  do await faults.run(round.places);
  while (
    !round.halted() &&
    round.places.size > 0 &&
    (await markStale(round, book.marks, filesOf("waiting", "missed", "lost"), true))
  );
  if (!round.halted()) faults.explain();
  return tell(book);
}

if (import.meta.main) {
  await runCommand(
    {
      name: "mutate",
      usage: USAGE,
      options: { diff: "text", exclude: "list", until: "time" },
      positionals: [2, Number.POSITIVE_INFINITY],
    },
    async (args) => {
      const [verb = "", tree = "", ...paths] = args.positionals;
      const home = gitText(resolve(tree), "rev-parse", "--show-toplevel");
      const base = args.value("diff");
      if (verb === "sweep") {
        const given = { exclude: args.list("exclude"), until: args.time("until") };
        return Number((await onFrozenTree(home, given, (round) => sweep(round, home, paths, base))) > 0);
      }
      if (verb !== "status") return args.die(USAGE, 2);
      return Number(tell(openBook(home, home, paths, base)) > 0);
    },
  );
}
