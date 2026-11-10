# Memory packages: how the parallel sessions work

The contract is [docs/memory.md](../memory.md); this page is the short form of its §12 for the seven
sessions that build at the same time. Where the two differ, the contract and
[ownership.json](ownership.json) decide.

## Rules

- **Ownership is exclusive.** Change only what `ownership.json` gives your package, plus
  `test/memory/<package>/**`, `docs/memory/<package>.md`, tests that mirror a source file you own
  (`test/x/y.test.ts` or `test/x/y-*.test.ts` for `src/x/y.ts`) and new migrations in your blocks.
  A new dependency is a request to the maintainers, except in `sources`, which owns `package.json`.
- **Build against contracts, not against each other.** Your seams are the ports in
  `src/contracts/ports.ts`. Only the integration connects real implementations.
- **Registration files are not yours:** migration indexes, `src/http/app.ts`, `src/mcp/server.ts`, the
  approval navigation, the `doctor` table, the CLI route table, `src/main.ts`, the redaction targets
  and the shared documents all belong to `integration`. A migration is never changed once added.
- **Done** means green `pnpm lint && pnpm typecheck && pnpm test`, a green ownership check, your
  `docs/memory/<package>.md` with the departures of your block, and one commit per checkable step.

## Branches and blocks

Branch from `integrate/phase1` after package 0.

| Package | Branch | Scope migrations | Ops migrations | Departures |
|---|---|---|---|---|
| `kinds` | `feat/memory-kinds` | 0012–0013 | 0008–0010 | D291–D300 |
| `identity` | `feat/memory-identity` | 0014–0016 | 0011–0013 | D301–D310 |
| `extraction` | `feat/memory-extraction` | 0017–0019 | 0014–0016 | D311–D320 |
| `sources` | `feat/memory-sources` | 0020–0022 | 0017–0019 | D321–D330 |
| `output` | `feat/memory-output` | 0023–0025 | 0020–0022 | D331–D340 |
| `quality` | `feat/memory-quality` | 0026–0028 | 0023–0025 | D341–D350 |
| `view` | `feat/memory-view` | – | – | D281–D290 |

## Ownership check

```sh
node scripts/check-ownership.mjs                  # the diff of this branch against integrate/phase1
node scripts/check-ownership.mjs --package kinds  # when the branch name says no package
node scripts/check-ownership.mjs --base <ref>     # against another base
# before a merge the verdict comes from the script of the base, not of the branch:
# git show origin/integrate/phase1:scripts/check-ownership.mjs > /tmp/check-ownership.mjs
# node /tmp/check-ownership.mjs --package <id> --base origin/integrate/phase1
node scripts/check-ownership.mjs --check-map      # only the map: blocks and overlaps
```

Exit 0 is clean, 1 prints one finding per line, 2 means the check could not run. Your document may
name departures from D271 on only inside your block, so cite the contract's by section (`§3`).

## What package 0 gives you

- **Fakes, `src/contracts/fakes`:** a test double for every port and connector, for tests only;
  `FakeIdentityPort` runs the stages in memory, per scope, `FakeQualityGate` stays green until a test blocks.
- **Fixtures, `test/fixtures/contracts`:** invented `valid` and `invalid` samples of each contract
  shape, read through `index.ts`. `conformance.ts` holds the suites a port must pass, which the
  integration also runs against the real implementations. Use both as they are.
- **`test/helpers/migrate-with.ts`:** `scopeDbWith` and `opsDbWith` give a fresh file with everything
  registered plus your migrations; `upgradeScope` and `upgradeOps` add them to an open file.
- **`test/helpers/mcp-with.ts`:** `mcpWith(ctx, registrars)` runs the real server with your tools
  behind an in-memory client; `mcpCaller(grant)` gives a person caller.

## Contract changes

Nothing under `src/contracts/`, `src/config/memory/` or in `docs/memory.md` changes on your branch. A
needed change goes to the maintainers as an addendum to package 0, and all branches follow.
