# Governance

Groundnote is a young project with one maintainer. This page says how that works today and what
changes when more people join. It will be rewritten when the second maintainer arrives.

## Who decides

The lead maintainer listed in [MAINTAINERS.md](MAINTAINERS.md) decides what is merged, what goes on
the [roadmap](ROADMAP.md) and when a release is cut. Decisions are made in public, in issues and
pull requests, with the reason written down. A decision can be questioned there at any time.

Once there are two or more maintainers, a change needs the approval of one maintainer who did not
write it. If maintainers disagree and the discussion does not settle it, the lead maintainer
decides and records why.

## Changes that need more care

Three things are the core of the project: approval (only a person or deterministic code adopts a
rule), scope isolation and authentication. A change to any of them starts with an issue, and the
contract in [docs/architecture.md](docs/architecture.md) changes before the code does, as described
in [CONTRIBUTING.md](CONTRIBUTING.md).

Security reports follow [SECURITY.md](SECURITY.md) and stay private until a fix is out.

## Becoming a maintainer

There is no fixed count of pull requests. A contributor is invited when they have, over several
months, sent changes that needed little rework, reviewed other people's work with care and shown
that they understand the three areas above. Any maintainer can propose someone, and the lead
maintainer decides. New maintainers are added to [MAINTAINERS.md](MAINTAINERS.md) in a pull request and become
owners of the npm organisation ([docs/releasing.md](docs/releasing.md#npm-package)).

Maintainers who have been inactive for a year, or who ask to step down, move to an emeritus list in
that file. Their commit rights end, and they are welcome back.

## Code of Conduct

The [Code of Conduct](CODE_OF_CONDUCT.md) applies to everyone, maintainers included. A report about
a maintainer goes to the remaining maintainers. As long as there is only one, say so in the report;
it will then be handled by an outside person agreed with the reporter.

## The name and the logo

The code is licensed under Apache-2.0, which does not cover the name or the marks. See
[docs/brand/README.md](docs/brand/README.md).
