# Roadmap

What comes next, without dates. One person works on this, so the order is firmer than the timing.
Anything here can change; an open issue is the place to argue for a different order.

The working list with files, constraints and open questions is
[docs/architecture.md §15](docs/architecture.md#15-next-slices). Search proposals backed by
measurements are in [docs/roadmap.md](docs/roadmap.md).

## Now: 0.6.0

A minor release, in which a front end of the operator can show a person the open asks and pass on their yes or no
(`access.delegate`, off without the block), and the extraction names the configured relation kinds to the model and drops
a relation of any other; 0.5.4 let a scope keep the order of stages a and b while stage c filters, and 0.4.0 brought the
standing discard policy, which a person attests per scope, and the runner installed from the release image. What each release contains is in the
[changelog](CHANGELOG.md); the steps are in [docs/releasing.md](docs/releasing.md).

Groundnote is early, and the API may still change.

## Next

1. **Litestream supervision by the service.** Today backups run from an OS timer, and the Litestream
   restore has not yet been run against the real binary.
2. **API providers for stage b.** Stage b runs a local model only.
3. **Digest and model classifier for the approval modes.** Specified in
   [docs/approval-modes.md](docs/approval-modes.md).

## Search

These come from measuring on real data, see [docs/roadmap.md](docs/roadmap.md):

- Choose search terms by how rare they are in the scope, not by their position in the text.
- A relevance gate per scope, and a line in every answer that says why a hit came up.
- A contradiction check when a rule is proposed.

The default for `search.min_coverage` stays unset until the threshold has been measured on real
data.

## Later

- A test set per scope (`test_case`, `test_run`), so each instance can measure its own search.
- Spending limits per context for extraction.
- Proactive notices. These wait for the relevance gate: a notice that is often wrong teaches people
  to ignore the one that matters.

## Smaller open items

`restore --from export`, entity updates from the CLI, people editing entities on the approval page
and a source language on `POST /v1/sources`. Each is
described in [docs/architecture.md §15.5](docs/architecture.md#155-smaller-open-items).
