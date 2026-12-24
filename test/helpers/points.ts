export const sixPoints = (heavy: Readonly<Record<number, 2>> = {}) =>
  ["cause", "scope", "figures", "risk", "decision", "next step"].map((name, at) => ({
    point: `The answer names the ${name}.`,
    shown: `A sentence on the ${name} that agrees with the inputs.`,
    source: `Brief, passage ${String(at + 1)}`,
    weight: heavy[at + 1] ?? 1,
  }));
