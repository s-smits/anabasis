export function tallied(wins: number, losses: number, ties: number) {
  const tally = { wins, losses, ties };
  const differences = [
    ...Array.from({ length: wins }, () => 1),
    ...Array.from({ length: losses }, () => -1),
    ...Array.from({ length: ties }, () => 0),
  ];
  return {
    scored: { ...tally, differences },
    frontier: { ...tally, differences },
    retained: "unmeasured",
    families: {},
  };
}
