// The net watch reads each link's rate from two Tailscale reports in a row, and the intranet counts a
// link seen from both ends once.
import { expect, test } from "bun:test";
import { linksBetween, nicsBetween, pairsOf, reportOf } from "../tools/runs/watch.ts";

const status = (rx: number, tx: number) =>
  JSON.stringify({
    Self: { HostName: "a" },
    Peer: {
      k1: { HostName: "b", RxBytes: rx, TxBytes: tx, CurAddr: "10.0.0.2:41641", Relay: "ams" },
      k2: { HostName: "idle", RxBytes: 0, TxBytes: 0, CurAddr: "", Relay: "ams" },
      k3: { HostName: "odd", RxBytes: "many" },
    },
  });

test("a link's rate comes from the bytes between two reports, and a counter that went back reads as none", () => {
  const first = reportOf(status(1000, 500));
  const before = reportOf(status(2000, 1000));
  const now = reportOf(status(6000, 3000));
  if (first === null || before === null || now === null) throw new Error("no report");
  expect(now.peers.map((peer) => peer.name)).toEqual(["b", "idle"]);
  const [link, ...rest] = linksBetween({ ...before, at: 0 }, { ...now, at: 2000 }, first);
  expect(rest).toEqual([]);
  expect(link).toEqual({ name: "b", path: "direct 10.0.0.2:41641", down: 2000, up: 1000, moved: 7500 });
  const reset = reportOf(status(10, 10));
  if (reset === null) throw new Error("no report");
  expect(linksBetween({ ...now, at: 0 }, { ...reset, at: 1000 }, first)[0]).toMatchObject({ down: 0, up: 0 });
  expect(reportOf("not json")).toBeNull();
});

test("each link counts once, at the larger of its two ends' readings, busiest first", () => {
  const link = (name: string, down: number, up: number, moved: number) => ({
    name,
    path: "",
    down,
    up,
    moved,
  });
  expect(
    pairsOf([
      ["a", [link("c", 10, 0, 10), link("b", 100, 50, 1000)]],
      ["b", [link("a", 40, 90, 900)]],
    ]),
  ).toEqual([
    { ends: "a↔b", now: 150, moved: 1000 },
    { ends: "a↔c", now: 10, moved: 10 },
  ]);
});

test("physical NIC lines parse alongside Tailscale peers and exclude loopback or tunnel interfaces", () => {
  const sample = (enRx: number, enTx: number, wlRx: number, wlTx: number, peerRx: number) =>
    [
      "nic lo0 999999 999999",
      "nic utun4 50000 50000",
      "nic awdl0 12000 1000",
      "nic tailscale0 4000 4000",
      "nic docker0 100 100",
      `nic en0 ${enRx} ${enTx}`,
      `nic wlp3s0 ${wlRx} ${wlTx}`,
      `ts ${status(peerRx, 500)}`,
    ].join("\n");
  const first = reportOf(sample(1000, 2000, 100, 100, 1000));
  const before = reportOf(sample(2000, 3000, 100, 100, 2000));
  const now = reportOf(sample(12_000, 7000, 1100, 100, 6000));
  if (first === null || before === null || now === null) throw new Error("no report");
  expect(now.nics.map((nic) => nic.name)).toEqual(["en0", "wlp3s0"]);
  expect(now.peers.map((peer) => peer.name)).toEqual(["b", "idle"]);
  expect(nicsBetween({ ...before, at: 0 }, { ...now, at: 2000 }, first)).toEqual([
    { name: "en0", down: 5000, up: 2000, movedDown: 11_000, movedUp: 5000 },
    { name: "wlp3s0", down: 500, up: 0, movedDown: 1000, movedUp: 0 },
  ]);
  const reset = reportOf(sample(50, 50, 0, 0, 10));
  if (reset === null) throw new Error("no report");
  expect(nicsBetween({ ...now, at: 0 }, { ...reset, at: 1000 }, first)).toEqual([
    { name: "en0", down: 0, up: 0, movedDown: 0, movedUp: 0 },
  ]);
});
