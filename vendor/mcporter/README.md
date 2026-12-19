# MCPorter

[Upstream source](https://github.com/openclaw/mcporter/blob/c662547d9ac7cc8090fead16b4b4aa06139e1eb0/src/cli/generate/tools.ts) at `c662547d9ac7cc8090fead16b4b4aa06139e1eb0`, MIT. The licence is reproduced here.

Anabasis adapts `extractOptions`, `assignCliNames` and `toCliOption` in `src/tools/coding.ts`. Input is the validated native schema. The command keeps each original property as its destination, so collision checks use the flag itself instead of Commander's storage key. Only `help` is reserved. Names already start with a letter. Fields keep the five supported types, including integers. The sandbox uses Python's standard argument parser to dispatch the resulting options to the local JSON executable. No server, transport or generator is required.
