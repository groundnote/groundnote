# Approval and autonomy: decide how much Groundnote adopts by itself

A **proposal** is a rule, note or other entry that an agent or the extraction filed with a quote as evidence.
It becomes valid only when it is **adopted**. The approval mode decides who adopts: a person, or a fixed program
that classifies the proposal with patterns. **No model decides.** No MCP tool, API route or CLI command can change
the mode: it is set only in `groundnote.json` and read at start.

## The three modes

| Mode (`approval.mode`) | Name | A proposal without a mandatory exception is... | The approval page shows |
|---|---|---|---|
| `manual` | C | held for a person. | everything |
| `classified` | B | adopted if it touches no sensitive class, or only classes you set to `auto`. | sensitive classes and exceptions |
| `autonomous` | A | adopted, unless you set a sensitive class to `review`. | exceptions only |

Without an `approval` block every scope runs `manual`. This is deliberate: an upgrade never starts adopting by
itself. The mode can be set globally (`approval.mode`) and per scope (`approval.scopes.<scope>.mode`).

## How a proposal is classified

Classification runs in every mode, so the logs and the exceptions page are complete. The first matching rule wins:

1. A secret in the proposal (API key, password and similar): refused with `422 secret-detected`. Nothing is stored.
2. A **mandatory exception**: held for a person, in every mode. A trust ground you switched on for the scope comes
   next and may adopt.
3. An **open conflict**: another statement of the scope disagrees (a `contradicts` link, another value for the same
   key). Held, reason `contradiction`, basis `open-conflict`.
4. Mode `manual`: held.
5. A touched sensitive class set to `review`: held.
6. A **commitment with a due date**: held, reason `mode`, basis `mode-hold:due`. A deadline needs a person; this is
   fixed and cannot be configured.
7. The scope reached `max_auto_per_day` today: held, reason `daily-limit`.
8. Otherwise: adopted automatically and marked as auto-adopted in every answer.

An agent reads every statement adopted without a person (by the mode or a trust ground) as `confirmed` with the basis
`policy`, `operator_self` or `two_sources`, in the order of relevance like every statement, with the line `trust: confirmed
without a person (<basis>)` before it. Only a statement a person confirmed is the basis for money, a deadline or an action with
effect outside.

**Sensitive classes** you can set per scope: `personal-data`, `legal`, `pricing`.
In `classified` and `manual` they default to `review`. In `autonomous` they default to `auto`.
The class `access` is a mandatory exception, so it cannot be set.

**Mandatory exceptions** cannot be configured. A config that names one in `classes` is refused at start
(`mandatory-exception-not-configurable`). They include: `payment` (IBAN and payment words, amounts at or above
`amount_threshold_eur`), `secret`, `contradiction` (the proposal replaces or overlaps a confirmed rule),
`external-sensitive` (an external sender and a sensitive class; an e-mail address alone does not count since ruleset
`r15`, so in `autonomous` an external "your contact is now …" is adopted unless something else holds it), `injection` (signs of prompt injection),
`unchecked-quote` (manual sources), `uncertain` (the scan could not decide), `access`, `large-subtree`, `volume`
(too many entries from one source), `quality-gate`, `quote-support` and `one-off` (a rule that names a near date).
The full list and triggers: [Approval modes](../approval-modes.md) section 5.4.

A proposal that was held is not adopted later by the program on its own, not the next day and not after a config
change. Three things read it again: a new version of its source, the trust follow-up (`groundnote trust rerun`) and,
after you switched a scope from `manual` to `autonomous` or `classified`, the approval rerun on your call
(`groundnote approval rerun <scope>`, [D455](../abweichungen.md)). The rerun adopts what the scope's current settings now
adopt, under every hold above: a mandatory exception, also one the quote judge or the quality gate raised when the
proposal came in, an open conflict, a commitment with a due date, a class set to `review`, a request you dismissed (for
good, also after the source changed) and the daily limit. Run it with `--dry-run` first; it stores nothing and names
what a run would adopt. Set `proposal_ttl_days` to `null` before you switch the mode, so the backlog does not expire
first. When a run stops at the daily limit, run it again from the start the next day, without `--after`.

A proposal of the extraction that the quote judge held for `quote-support` before its window showed a forwarded or
quoted mail in context can be asked again: `groundnote approval rejudge <scope> --dry-run` names how many would be asked
and what that costs, without asking; the same without `--dry-run` asks ([D470](../abweichungen.md)). Each proposal is
asked once per version of it and its source. A `supported` answer lifts only that exception, adopts nothing and gives
no trust ground: run `groundnote approval rerun <scope> --dry-run` afterwards. A quote from an attachment and a proposal
an agent made stay with you; the answer counts the latter as `skipped_not_extraction`. The rejudge stops at 500 judge calls per scope and day, at half the monthly cap of
the grant `service:quote-support`, and while new proposals wait for the judge; it then exits 5, names the reason and
where to go on, and `groundnote doctor` shows the line `approval-rejudge` in yellow until a run ends without a stop.

Every Monday the program draws up to `approval.auto_sample.size` (default 10) statements per scope that it adopted
without you in the week before ([D458](../abweichungen.md)). They appear under "Auto-adopted sample" on the requests
page (`/approval/asks?scope=<scope>`): "Right" keeps a statement, "Wrong" revokes it with a reason. Only your own
decision counts as a verdict, also a spoken yes that ends in a confirmation by your person grant; an agent cannot judge.
When more than 20 % of at least 5 judged statements of the last 28 days were wrong, the brake engages: nothing is
adopted by mode or class until you, the operator, in person at your own terminal, release it with
`groundnote approval brake release <scope> --as <your email> --reason <text>`; it asks you to type the scope. The brake
does not run out when the wrong statements are older than 28 days; it holds until you release it. Your own mails and two independent sources still adopt. `groundnote doctor` shows `approval-brake` in
red while the brake holds and `approval-sample` in yellow while a statement waits longer than 14 days for your verdict.

A model can judge the same sample beside you, as a measure only ([D490](../abweichungen.md)): it never engages or releases
the brake. Set `approval.auto_sample.judge` to `{"provider": "anthropic", "model": "<model>"}`, switch a scope on with
`approval.scopes.<scope>.auto_sample.judge.enabled: true` (its `providers_allowed` must list `anthropic`), and give the
runner a service grant with only that right: `groundnote grants add --kind service --scope <scope> --rights judge`. Its
token reads the statements and source windows of the scope, so keep it like the token of the extraction runner. The runner
is a program on a machine with a logged-in `claude` CLI; `examples/runner/judge.sh` starts one run, for example once a day:

```sh
GROUNDNOTE_URL=https://groundnote.example.org GROUNDNOTE_TOKEN_FILE=/opt/groundnote/judge.token \
  GROUNDNOTE_HOME=/opt/groundnote GROUNDNOTE_DRY_RUN=1 sh examples/runner/judge.sh acme
```

Check: the dry run exits 0 and its line `judge-runner-run` on stderr names `"left"` for the scope without asking a model;
without `GROUNDNOTE_DRY_RUN` it judges, and `groundnote approval sample judge-status acme` shows the run with its classes.
Exit 3 means the model gave no answer twice in a row (quota, login), exit 4 that the server refused the grant. Behind
Cloudflare Access the runner sends a service token of its own in place of the grant token
([examples/runner/README.md](../../examples/runner/README.md#behind-cloudflare-access)).
`groundnote doctor` shows `approval-sample-judge` in yellow when a week stays unjudged for more than 8 days. Way back: set
the switch to `false` and restart; the server then hands out nothing, and `groundnote grants revoke` ends the token.

## Settings

All keys sit under `approval` in `groundnote.json`.

| Key | Default | Meaning |
|---|---|---|
| `mode` | required in the block | `manual`, `classified` or `autonomous`. |
| `scopes.<scope>.mode` | block's mode | Mode for one scope. |
| `scopes.<scope>.classes` | none | `{"pricing": "auto"}`; keys from the three settable classes. Refused in a `manual` scope. |
| `scopes.<scope>.internal_participants` | `[]` | Exact e-mail addresses of your own people, no domains. See below. |
| `max_auto_per_day` | `20` | Automatic adoptions per scope and day (in your `zone`). `0` means never adopt. |
| `amount_threshold_eur` | `1000` | An amount at or above is `payment`, below is `pricing`. |
| `proposal_ttl_days` | `14` | Days an untouched proposal stays in the queues. `null`: never. |
| `internal_senders` | `[]` | Domains or addresses counted as internal for mail. Needs `authserv_ids`. |
| `authserv_ids` | `[]` | Domains of the mail servers whose `Authentication-Results` you trust. |

Other keys (`subtree_max_nodes`, `max_auto_structure_per_day`, `max_auto_structure_per_grant_per_day`) govern
structure changes; see [Configuration reference](configuration-reference.md).

### `internal_participants`

For meeting transcripts, nothing proves who spoke. A speaker counts as internal only if the speaker's address is
listed here and the meeting's calendar entry vouches for it. Internal speakers lift the `external-sensitive`
exception and skip the text scan.

> [!WARNING]
> In a scope that lists `internal_participants` and runs `autonomous`, or sets a class to `auto`, a prepared
> invitation and a guest using an absent colleague's name are enough to get a rule about personal data, legal
> terms or prices adopted without a person. Keep `personal-data`, `legal` and `pricing` on `review` in such
> scopes. `groundnote doctor` warns with `approval-participants`.

### `proposal_ttl_days`

A proposal nobody touched for this many days **expires** from the queues. Nothing is adopted and no decision is
written. Commitments with a due date, contradictions, waiting and redacted proposals never expire. Expired
proposals are listed at `/approval/expired`, where a person can put one back. Search with `include_proposals` still
finds them.

> [!CAUTION]
> An instance that already has an `approval` block lets its backlog older than 14 days expire at the first tick
> after the update that introduced this setting. Before that tick, `groundnote doctor` warns on `approval-expiry`
> with the number. Set `proposal_ttl_days` to `null` to keep proposals indefinitely.

## The approval page

People decide at `/approval` on your instance, for example `https://groundnote.example.org/approval`. It needs
a person grant with the right `decide`. In production it sits behind its own Cloudflare Access application
([Security checklist](security.md)).

| Page | Shows |
|---|---|
| `/approval` | Open proposals, per scope its mode and counts of exceptions and auto-adopted rules. |
| `/approval/exceptions?scope=<scope>` | Proposals with a mandatory exception, grouped by kind, with the reason. |
| `/approval/auto?scope=<scope>&since=<day>` | Rules adopted automatically in a period, with a form to revoke each, and checkboxes to revoke up to 200 with one reason. |
| `/approval/expired?scope=<scope>` | Expired proposals, with a button to put one back. |

`groundnote approvals open` prints the link; it makes no request.

## Retract and revoke

- **Retract** an auto-adopted rule: the rule gets a `superseded` version and stops being valid. The history stays.
  A service or person with the right `propose` can do it, with MCP `rule_retract`, `POST /v1/rules/:id/retract` or
  the CLI. It works only while the newest decision of the rule is the program's. For a rule a person confirmed, it
  answers `not-auto-adopted`.
- **Revoke** on the approval page: a person ends any rule, with a reason. Use `/approval/auto` for auto-adopted
  rules.
- Retracts do not refill the daily limit.

## Prerequisites

- A running instance, a scope and a person grant with `decide` ([Quickstart](quickstart.md)).
- Access to `groundnote.json` and the ability to restart the service.
- For retract from the command line: `GROUNDNOTE_URL` and a bearer token in `GROUNDNOTE_API_TOKEN`, or the same
  keys in the CLI config ([CLI](../cli.md)).
- Time: run each stage below for at least a week before the next.

## Steps

Give autonomy in stages. Change one scope at a time, and start with the scope that has the least sensitive content.
`<scope>` stands for a scope name, for example `sales`.

1. **Stage 0, everything manual.** This is the default. Work through the approval page for a week and note which
   proposals you confirm without changes.

2. **Stage 1, `classified` with all classes on `review`.** Proposals without any sensitive pattern are adopted.
   Everything else waits. Keep the daily limit low.

   ```json
   {
     "approval": {
       "mode": "classified",
       "max_auto_per_day": 5,
       "scopes": {
         "sales": { "mode": "classified" }
       }
     }
   }
   ```

3. Restart the service.

   ```sh
   docker restart groundnote
   ```

4. **Review what was adopted, daily at first.** Open the list and revoke what is wrong.

   ```sh
   docker exec groundnote groundnote approvals open
   ```

   Append `/auto?scope=sales` to the printed `…/approval` link. Do the same for the exceptions page.

5. **Stage 2, one class on `auto`.** Pick the class that proved harmless in your scope, for example `pricing`
   without amounts above the threshold. Do not set `personal-data` or `legal` to `auto` in a scope that lists
   `internal_participants`.

   ```json
   {
     "approval": {
       "mode": "classified",
       "max_auto_per_day": 20,
       "scopes": {
         "sales": { "mode": "classified", "classes": { "pricing": "auto" } }
       }
     }
   }
   ```

6. Restart again with `docker restart groundnote` and repeat step 4.

7. **Stage 3, `autonomous`.** Only for scopes where a wrong rule costs little. Mandatory exceptions still hold.

   ```json
   {
     "approval": {
       "mode": "autonomous",
       "scopes": {
         "sales": { "mode": "autonomous", "classes": { "legal": "review", "personal-data": "review" } }
       }
     }
   }
   ```

8. Restart with `docker restart groundnote`.

## Expected output

- After a restart with a valid block, `groundnote doctor` shows no refusal for the `approval` block. An invalid
  block refuses the start with the config path and a message such as `approval-scope-unknown`,
  `approval-classes-in-manual` or `mandatory-exception-not-configurable`.
- A new proposal arrives with `adoption` set to `auto` (adopted, marked "auto-adopted") or `review` (waits,
  with `reasons`).
- `/approval` shows, per scope, its mode and the number of exceptions and of rules adopted today.

## Check

1. Run the doctor and read the lines `approval-participants` and `approval-expiry`.

   ```sh
   docker exec groundnote groundnote doctor
   ```

2. File a test proposal that must be held, for example a rule that mentions an IBAN, and confirm it appears under
   `payment` on `/approval/exceptions?scope=sales`. If it was adopted, stop and go back one stage.
3. File a harmless test rule with a real quote and confirm it is auto-adopted as intended at your stage.

## Roll back

1. Set the scope's mode to `manual`, or remove the `approval` block (every scope is then `manual`), and restart.

   ```sh
   docker restart groundnote
   ```

2. List what was adopted automatically since the stage began. Open `/approval/auto?scope=sales&since=<day>`,
   where `<day>` is a date in the form `2026-11-01`.
3. Retract each rule that is wrong. `<rule>` is a rule reference with its version, for example `rule/sales-0012@2`.

   ```sh
   groundnote rule retract <rule> --reason "adopted at an autonomy stage we left"
   ```

   The command is a thin client of the API. Run it where `GROUNDNOTE_URL` and an API token are set. A person can
   instead revoke on the approval page.

Rules already adopted stay valid until retracted or revoked. A mode change does not touch them.

Related: [Extraction](extraction.md), [Security checklist](security.md), [Approval modes](../approval-modes.md).
