import { tmpdir as hostTmpdir } from "node:os";

export {
  availableParallelism,
  constants,
  cpus,
  homedir,
  hostname,
  loadavg,
  type as systemType,
} from "node:os";

export function tmpdir(): string {
  return Bun.env.ANA_TEST_TMPDIR ?? hostTmpdir();
}
