export async function withEnv<T>(
  given: Readonly<Record<string, string | undefined>>,
  run: () => T | Promise<T>,
): Promise<T> {
  const lay = (held: Readonly<Record<string, string | undefined>>) => {
    for (const [name, value] of Object.entries(held))
      if (value === undefined) Reflect.deleteProperty(Bun.env, name);
      else Bun.env[name] = value;
  };
  const before = Object.fromEntries(Object.keys(given).map((name) => [name, Bun.env[name]]));
  lay(given);
  try {
    return await run();
  } finally {
    lay(before);
  }
}
