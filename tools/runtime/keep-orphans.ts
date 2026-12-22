import { isRecord } from "#src/meta/json-shape.ts";

delete Bun.env.BUN_FEATURE_FLAG_NO_ORPHANS;
const started = { ...Bun.env };

const own = (options: unknown) => {
  const given = isRecord(options) ? options : {};
  return { ...given, env: given.env ?? started };
};
const starting = <Start extends typeof Bun.spawn | typeof Bun.spawnSync>(start: Start): Start =>
  new Proxy(start, {
    apply: (target, self, [first, options]) => {
      const words = Array.isArray(first) ? [first, own(options)] : [own(first)];
      const child: unknown = Reflect.apply(target, self, words);
      return child;
    },
  });

// SAFETY: Bun gives a child without an `env` the variables it read at start-up, so deleting the flag alone leaves it in those children.
Object.assign(Bun, { spawn: starting(Bun.spawn), spawnSync: starting(Bun.spawnSync) });
