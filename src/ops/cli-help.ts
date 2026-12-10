/** Help texts of every command (consistent with docs/cli.md); printed on stderr, never stdout. */

export interface CommandHelp {
  readonly usage: readonly string[];
  readonly about: string;
  readonly examples: readonly string[];
}

export const HELP: Readonly<Record<string, CommandHelp>> = {
  search: {
    usage: [
      "groundnote search [<text>] --scope <s>... [--cross-scope] [--term <t>]... [--relation <kind>:<name>]",
      "                  [--as-of <YYYY-MM-DD>] [--include-proposals | --confirmed-only] [--limit <1-50>] [--entity <id>] [--body <file|->] [--json]",
    ],
    about: "Searches rules in one or more scopes and prints the bundles (head, groups, line). Body: SearchRequest.",
    examples: ['groundnote search "Haken in RAL 9005, tiefschwarz" --scope acme', 'groundnote search --scope acme --term lieferzeit --relation customer:"Müller GmbH" --json'],
  },
  get: { usage: ["groundnote get <rule-id> [--version <n>] [--json]"], about: "Shows a rule with all versions and decisions.", examples: ["groundnote get acme-0012"] },
  bundle: { usage: ["groundnote bundle <rule-id> [--version <n>] [--json]"], about: "Shows only what a search would show for the rule.", examples: ["groundnote bundle acme-0012 --json"] },
  provenance: {
    usage: ["groundnote provenance <rule-id> [--version <n>] [--json]"],
    about: "Shows source, quote, excerpt or meeting window, thread and attachments of a rule.",
    examples: ["groundnote provenance acme-0012 --version 2 --json"],
  },
  "proposals list": { usage: ["groundnote proposals list --scope <s> [--json]"], about: "Lists the open proposals of a scope.", examples: ["groundnote proposals list --scope acme"] },
  propose: {
    usage: [
      "groundnote propose [--body <file|->] [--scope <s>] [--kind rule|note] [--statement <text>]",
      "                   [--source-kind jamie|mail|chat|manual] [--source-id <id>] [--quote <text>] [--timestamp-s <n>] [--link <url> | --no-link]",
      "                   [--said-at <instant>] (--speaker <name> | --no-speaker) [--relation <kind>:<name>]... [--keyword <k>]...",
      "                   [--valid-from <day>] [--supersedes <rule-id>] [--json]",
    ],
    about:
      "Stores a proposed rule; it counts only after a person confirms it on the approval page (approval_url). Body: ProposalRequest. No defaults: speaker and, for a manual source, the link are stated (--speaker or --no-speaker, --link or --no-link) unless the body has them; only relations and keywords ([]) and supersedes (null) are filled.",
    examples: [
      'groundnote propose --scope acme --kind rule --statement "Schwarze Haken: immer erst die Lieferzeit abfragen" --source-kind manual --quote "Lieferzeit abfragen" --no-link --said-at 2026-11-04T09:12:34Z --no-speaker --valid-from 2026-11-04',
      "groundnote propose --body proposal.json --json",
    ],
  },
  "rule retract": {
    usage: ["groundnote rule retract <rule/id@n> --reason <text> [--json]"],
    about: "Retracts a rule version that the policy adopted automatically; a new superseded version ends it. Anything else answers not-auto-adopted: a person revokes it on the approval page.",
    examples: ['groundnote rule retract rule/acme-0012@2 --reason "the person says this was a joke"'],
  },
  "rule attest": {
    usage: ["groundnote rule attest <scope> <id>@<n> --as <email>"],
    about:
      "Confirms one statement on use as the named person grant (decide and the scope): shows statement, quote, source, date and the hint limit, then asks you to type the rule id. Needs a terminal on stdin, stdout and stderr (exit 64 attest-needs-terminal otherwise); no --yes, no --json. Only the operator runs it, never an agent. A payment exception or a conflict goes to the approval page.",
    examples: ["groundnote rule attest acme acme-0012@2 --as anna@example.org"],
  },
  "trust weekly": {
    usage: ["groundnote trust weekly <scope> [--json]"],
    about:
      "Lists the at most ten unconfirmed or disputed statements of the scope that were used most in the last seven days, with quote, source, uses (grant-days and grants) and whether an agent asked. Confirms nothing: confirm on the approval page or with rule attest.",
    examples: ["groundnote trust weekly acme --json"],
  },
  "trust rerun": {
    usage: ["groundnote trust rerun <scope> [--after <seq>] [--json]"],
    about:
      "Reads the open proposals of the scope again and adopts those a trust ground now carries (operator-self: your own text of a mail sighted in your Sent folder, which the quote-support judge found supported). Nothing else changes; the counts per reason say why the rest stays. At most 200 a run; when more remain, run it again with the --after it names.",
    examples: ["groundnote trust rerun acme", "groundnote trust rerun acme --after 812"],
  },
  "approval rerun": {
    usage: ["groundnote approval rerun <scope> [--dry-run] [--after <seq>] [--json]"],
    about:
      "Classifies the open, never-decided proposals of the scope again under its current approval settings and adopts those whose outcome is now auto: a trust ground first, then the mode. Mandatory exceptions (also quote-support and quality-gate as raised at filing, quote-support until approval rejudge found the quote supported), open conflicts, commitments with a due date, classes set to review, a person's dismissed ask (for good) and the daily limit hold a proposal; the counts per basis say why. --dry-run stores nothing and names what the run would adopt. For the held proposals it also counts their reasons under the current ruleset (each exception and pattern, and those without an exception): a held proposal keeps its stored classification, so the approval page shows the old reasons until it is stored again. At most 200 a run; when more remain, run it again with the --after it names. After held daily-limit, run it again the next day from the start, without --after.",
    examples: ["groundnote approval rerun acme --dry-run", "groundnote approval rerun acme --after 812 --json"],
  },
  "approval rejudge": {
    usage: ["groundnote approval rejudge <scope> [--dry-run] [--after <seq>] [--json]"],
    about:
      "Asks the quote-support judge again for the open, never-decided proposals of the scope that carry the mandatory exception quote-support, with the window of today and the source's current version. A new supported lifts quote-support for that version; the run adopts nothing, a later approval rerun may. A quote from an attachment is never judged and stays held. At most 500 judge calls per scope and UTC day; the run halts while proposals wait for the live judge and once the grant service:quote-support spent half its monthly cap. A halt is named, exits 5 and shows in doctor (approval-rejudge). --dry-run calls no judge and stores nothing: it counts the windows (with context, quote alone, attachment) and the expected input tokens and USD. At most 200 a run; run it again with the --after it names.",
    examples: ["groundnote approval rejudge acme --dry-run", "groundnote approval rejudge acme --after 812 --json"],
  },
  "approval brake": {
    usage: ["groundnote approval brake release <scope> --as <email> --reason <text> [--json]"],
    about:
      "Releases the engaged sample brake of the scope: adoptions by mode or class start again until the next wrong verdict engages it. The brake engages when more than 20 % of at least 5 judged sample items of the last 28 days were wrong. --as names your own person grant with decide; an agent application's e-mail is refused. Refused while the brake is not engaged.",
    examples: ['groundnote approval brake release acme --as anna@example.org --reason "checked the wrong ones, settings fixed"'],
  },
  "approval discard-policy": {
    usage: [
      "groundnote approval discard-policy draft <scope> [--source <id>]... [--source-kind <kind>] [--kind <kind>] [--extracted-before <YYYY-MM-DD>] [--json]",
      "groundnote approval discard-policy list <scope> [--json]",
      "groundnote approval discard-policy attest <scope> <id> --as <email> [--json]",
      "groundnote approval discard-policy revoke <scope> <id> --as <email> [--json]",
      "groundnote approval discard-policy apply <scope> [--dry-run] [--after <seq>] [--json]",
    ],
    about:
      "A discard policy rejects held proposals whose first exception is volume under the current ruleset, never adopts. A draft rejects nothing; only the person attests it, in person at their own terminal (the scope typed) or on the approval page, after reading its dry run; the count they saw is checked again. It matches only proposals that existed at the attestation. The instance applies it on the hourly tick or with apply, in pages, under a daily limit; each rejection is a decision in the attesting person's name. revoke stops it.",
    examples: ["groundnote approval discard-policy draft acme --source mail:<x@example.org>", "groundnote approval discard-policy attest acme 1 --as anna@example.org", "groundnote approval discard-policy apply acme --dry-run"],
  },
  "approval standing-discard": {
    usage: [
      "groundnote approval standing-discard list <scope> [--json]",
      "groundnote approval standing-discard attest <scope> --as <email> --hit duplicate|volume|volume-any [--hit …] [--json]",
      "groundnote approval standing-discard revoke <scope> <id> --as <email> [--json]",
      "groundnote approval standing-discard sample <scope> --hit duplicate|volume|volume-any [--limit <n>] [--seed <n>] [--json]",
    ],
    about:
      "A standing discard policy rejects every held proposal, now and later, that is a duplicate of a standing original, held first by volume, or with volume-any held by volume at any place, while it is attested and not revoked; it never adopts. volume and volume-any exclude each other. Only the person attests or revokes it, in person at their own terminal (the scope typed) or on the approval page; attest first shows the dry run's count per hit. sample draws up to 100 proposals a hit would reject now, with the seed named, and stores nothing. Each rejection is a decision in the attesting person's name, under the shared daily limit. revoke stops the next one.",
    examples: ["groundnote approval standing-discard sample acme --hit volume-any --limit 30", "groundnote approval standing-discard attest acme --as anna@example.org --hit duplicate --hit volume-any", "groundnote approval standing-discard revoke acme 1 --as anna@example.org"],
  },
  "approval sample": {
    usage: ["groundnote approval sample judge-status <scope> [--json]"],
    about:
      "Shows what the external sample judge has left in the scope: its switch and model, the open items a runner would get, those that cannot be sent and why, open items drawn more than eight days ago, items that used up their attempts, the judgements of the UTC day against the limit, and the newest run with its stored judgements per class. Counts, times and classes only; builds the windows in a dry run and stores nothing.",
    examples: ["groundnote approval sample judge-status acme", "groundnote approval sample judge-status acme --json"],
  },
  "entity resolve": { usage: ["groundnote entity resolve --scope <s> <name> [--type <t>] [--json]"], about: "Finds entities by name or alias. Resolve before create.", examples: ['groundnote entity resolve --scope acme "Sales North"'] },
  "entity list": { usage: ["groundnote entity list --scope <s> [--page <n>] [--json]"], about: "Lists the top-level entities of a scope.", examples: ["groundnote entity list --scope acme --page 2"] },
  "entity tree": { usage: ["groundnote entity tree <entity-id> [--depth <1-3>] [--page <n>] [--json]"], about: "Shows an entity with its children.", examples: ["groundnote entity tree acme-e0002 --depth 2"] },
  "entity path": { usage: ["groundnote entity path <entity-id> [--json]"], about: "Shows the path from the top to the entity.", examples: ["groundnote entity path acme-e0007"] },
  "entity create": {
    usage: [
      "groundnote entity create [--body <file|->] [--scope <s>] [--type <t>] [--name <n>] [--alias <a>]...",
      "                         (--parent <entity-id> | --top) [--evidence <text>] [--force --reason <text>] [--json]",
    ],
    about: "Creates an entity at once; the scope's approval mode adopts it or a person confirms it. --parent or --top is required. Body: CreateInput.",
    examples: ['groundnote entity create --scope acme --type department --name "Sales North" --parent acme-e0002'],
  },
  "entity move": {
    usage: ["groundnote entity move <entity-id> (--parent <entity-id> | --top) --reason <text> [--json]"],
    about: "Moves an entity as a new version; the approval mode adopts it or a person confirms it. A large subtree waits as a request a person decides.",
    examples: ['groundnote entity move acme-e0007 --parent acme-e0020 --reason "reorganisation 2026-11"'],
  },
  "link list": { usage: ["groundnote link list --scope <s> --ref <endpoint> [--type <t>] [--grouped] [--page <n>] [--json]"], about: "Lists the links of an endpoint.", examples: ["groundnote link list --scope acme --ref entity/acme-e0011 --grouped"] },
  "link propose": {
    usage: [
      "groundnote link propose [--body <file|->] [--scope <s>] [--from <endpoint>] [--to <endpoint>]",
      "                        [--type concerns|belongs_to|mentions|contradicts|same_as|refines|related] [--confidence <0-1>] [--reason <text>] [--evidence <text>] [--json]",
    ],
    about: "Stores a proposed link (201, or 200 when it exists). Body: ProposeLinkInput.",
    examples: ['groundnote link propose --scope acme --from "source/mail:<2026-11-04.abc@example.org>" --to entity/acme-e0011 --type belongs_to --confidence 0.9 --reason "subject and signature name the machine"'],
  },
  "sources add": {
    usage: ["groundnote sources add --body <file|-> [--scope <s>] [--json]"],
    about: "Stores a mail or meeting transcript (SourceRequest, at most 10 MiB). A new source and an identical repeat both exit 0; the answer tells created.",
    examples: ["groundnote sources add --scope acme --body mail.json"],
  },
  "sources import": {
    usage: ["groundnote sources import <file> --scope <s> [--json]"],
    about: "Sends the messages of an .eml, .mbox or .json (a Jamie meetings.get body) one by one. Nothing from a file counts as authenticated. Answers counts and a code per failed message; exit 1 if any failed.",
    examples: ["groundnote sources import archive.mbox --scope acme --json"],
  },
  "sources refresh": {
    usage: ["groundnote sources refresh <source-id> --scope <s> [--json]"],
    about: "Asks the provider now and follows up as the watch does (ops socket). upstream unreachable is exit 1, deleted exit 0.",
    examples: ['groundnote sources refresh "jamie:7000000000000000001" --scope acme'],
  },
  "feeders login": {
    usage: ["groundnote feeders login <feeder-id> [--json]"],
    about: "Signs one person in for a graph-delegated feeder (device code, docs/m365.md). Prints a code and a Microsoft page; the person signs in there with the configured mailbox. The service keeps the refresh token encrypted. Exit 1 when the sign-in was declined, expired or made with another account.",
    examples: ["groundnote feeders login team-mail"],
  },
  "feeders status": {
    usage: ["groundnote feeders status [--json]"],
    about: "Shows jobs with their codes, subscriptions, watches, rejected events, unrouted entries and silent feeders (ops socket).",
    examples: ["groundnote feeders status --json"],
  },
  "sources get": {
    usage: ["groundnote sources get <source-id> --scope <s> [--include text,attachments] [--json]"],
    about: "Reads back a source this grant stored: metadata, fulltext_sha256, attachments; --include adds the texts.",
    examples: ['groundnote sources get "mail:<2026-11-04.abc@example.org>" --scope acme --json'],
  },
  scopes: { usage: ["groundnote scopes [--json]"], about: "Shows the grant's scopes with counts and lock state.", examples: ["groundnote scopes"] },
  status: { usage: ["groundnote status [--json]"], about: "Shows instance, version, stages, scopes and the check summary.", examples: ["groundnote status --json"] },
  export: {
    usage: ["groundnote export <scope> [--out <file>] [--json]"],
    about: "Writes the complete scope as .tar.gz.age, encrypted to the scope's key (mode 600, never overwrites); the key holder decrypts with age. Needs a person with decide: GROUNDNOTE_ACCESS_JWT.",
    examples: ["GROUNDNOTE_ACCESS_JWT=$(cloudflared access token -app https://groundnote.example.org) groundnote export acme"],
  },
  "approvals open": {
    usage: ["groundnote approvals open [--rule <rule-id>] [--json]"],
    about: "Prints the link to the approval page (stdout). No request, no browser: the person decides there.",
    examples: ["groundnote approvals open --rule acme-0012"],
  },
  "setup files": {
    usage: [
      "groundnote setup files --config <file> --ops-env <file> --instance <name> --zone <iana> --public-url <https-url>",
      "                       --team-domain <https-url> --aud-mcp <tag> --aud-approval <tag> --aud-api <tag> --scope <s>...",
      "                       (--at-rest luks | --at-rest attested --attested-at <YYYY-MM-DD>) --data-dir <abs> --key-dir <abs>",
      "                       --backup-directory <abs>",
      "                       --deadman-url <https-url> --retention-days <n> [--json]",
    ],
    about:
      "Writes groundnote.json and the ops environment file (mode 600, a new GROUNDNOTE_OPS_TOKEN and GROUNDNOTE_SESSION_SECRET, never shown) once; never overwrites (target-exists). At a terminal it asks for a missing flag. No approval block, no Cloudflare object. --json: {config, ops_env}.",
    examples: [
      "groundnote setup files --config /etc/groundnote/groundnote.json --ops-env /etc/groundnote/ops.env --instance werkstatt --zone Europe/Berlin --public-url https://groundnote.example.org --team-domain https://werkstatt.cloudflareaccess.com --aud-mcp <tag> --aud-approval <tag> --aud-api <tag> --scope acme --at-rest luks --data-dir /var/lib/groundnote/data --key-dir /var/lib/groundnote/keys --backup-directory /var/backups/groundnote --deadman-url https://hc.example.org/ping/abc --retention-days 30",
    ],
  },
  "setup service": {
    usage: ["groundnote setup service --person-email <email> [--runner extraction|judge]... [--token-dir <dir>] [--runner-access-common-name extraction|judge=<client id>]... [--json]"],
    about:
      "Creates, over the ops socket of the started service, every configured scope, the instance key, a key per scope, a person grant (read, propose, decide) and per --runner a service grant whose token goes to <token-dir>/runner.token or judge.token (mode 600), never to the screen. Behind Cloudflare Access, --runner-access-common-name binds the runner's grant to the client id of its Access service token instead: no token, no token file. --json: {scopes, keys, grants, token_files}.",
    examples: [
      "groundnote setup service --person-email anna@example.org --runner extraction --runner judge --token-dir /var/lib/groundnote/setup-tokens",
      "groundnote setup service --person-email anna@example.org --runner-access-common-name extraction=<client id> --runner-access-common-name judge=<client id>",
    ],
  },
  "scope create": { usage: ["groundnote scope create <name> [--json]"], about: "Creates a configured scope (ops socket).", examples: ["groundnote scope create acme"] },
  "grants list": {
    usage: ["groundnote grants list [--scope <s>] [--all] [--json]"],
    about: "Lists active grants (--all includes disabled ones); a bearer grant shows a fingerprint, never a token; an agent grant shows when it expires or that it has expired.",
    examples: ["groundnote grants list --scope acme"],
  },
  "grants add": {
    usage: [
      "groundnote grants add --kind person --email <email> --scope <s>... --rights read,propose,decide,redact [--label <l>] [--json]",
      "groundnote grants add --kind service [--access-common-name <cn>] --scope <s>... --rights read,propose,extract,handoff,judge [--label <l>] [--json]",
      "groundnote grants add --kind agent --scope <s>... --expires-in <days> [--access-common-name <cn>] [--label <l>] [--json]",
    ],
    about:
      "Adds a grant. A bearer service or agent grant prints its new token on stdout once (--json: inside {id, token}, for an agent {id, token, expires_at}). An agent always holds read only (no --rights) and expires after 1 to 90 days; without --access-common-name it needs dev-token mode.",
    examples: [
      'groundnote grants add --kind service --scope acme --rights propose --label "mail feeder" > feeder.token',
      "groundnote grants add --kind agent --scope acme --expires-in 30 --access-common-name abc123.access",
    ],
  },
  "grants disable": { usage: ["groundnote grants disable <grant-id> [--json]"], about: "Disables a grant for good.", examples: ["groundnote grants disable service:3"] },
  "backup run": {
    usage: ["groundnote backup run [--json]"],
    about: "Writes an encrypted copy of ops.sqlite and every created scope into backup.directory (ops socket); a failed copy exits 1, Litestream has nothing to copy.",
    examples: ["groundnote backup run", "groundnote backup run --json | jq '.scopes[] | select(.ok == false)'"],
  },
  "backup probe": {
    usage: ["groundnote backup probe [--scope <s>] [--json]"],
    about: "Restore drill: decrypts the newest backup into a throw-away directory, applies the live journal and compares it with live (ops socket); a failed check exits 3.",
    examples: ["groundnote backup probe --scope acme"],
  },
  "backup nightly": {
    usage: ["groundnote backup nightly [--json]"],
    about: "Runs backup run, then backup probe, then one GET to backup.deadman_url, only if both succeeded; for the daily timer.",
    examples: ["groundnote backup nightly --json", "docker exec groundnote groundnote backup nightly --json"],
  },
  "backup reseeded": {
    usage: ["groundnote backup reseeded --scope <s> [--json]"],
    about: "Records that the scope's Litestream prefix and local metadata are deleted; refused while Litestream still reads the file. Groundnote cannot see the bucket.",
    examples: ["groundnote backup reseeded --scope acme"],
  },
  "backup verify": { usage: ["groundnote backup verify [--scope <s>] [--json]"], about: "Checks the backups against live (ops socket); a failed check exits 3.", examples: ["groundnote backup verify --scope acme --json"] },
  "model fetch": {
    usage: ["groundnote model fetch [--model <id>] [--json]"],
    about: "Downloads the stage b model files into model_dir and checks size and SHA-256 of each; a mismatch exits 3 and keeps no file. Local, no ops socket.",
    examples: ["groundnote model fetch --model granite-embedding-97m-multilingual-r2"],
  },
  "model verify": {
    usage: ["groundnote model verify [--model <id>] [--json]"],
    about: "Checks the stage b model files in model_dir; a missing or changed file exits 3.",
    examples: ["groundnote model verify --json"],
  },
  "extraction status": {
    usage: ["groundnote extraction status <scope> [--json]"],
    about: "Shows the extraction jobs of a scope by state, overdue and over-volume jobs and the month's spending (ops socket); exit 1 while a job is overdue.",
    examples: ["groundnote extraction status acme"],
  },
  "extraction backfill": {
    usage: ["groundnote extraction backfill <scope> [--expired | --cut] [--dry-run] [--json]"],
    about:
      "Queues an extraction job for every current source version of the scope that has none for the current profile, and again the jobs a fault of the service ended (ops socket). --expired also queues the jobs whose lease ran out after the last retry (failed lease-expired). --cut queues only, under the current profile, the versions a job read in part: failed token-limit:<n>, and failed token-estimate-exhausted:<mark> once the estimate in force gives another mark (D451), also of a superseded prompt version, and old results that name attachments_not_read; nothing else, and the old jobs stay as their history (D438). --dry-run counts what the call would queue and the tokens and cost at most of it, and queues nothing.",
    examples: [
      "groundnote extraction backfill acme --dry-run",
      "groundnote extraction backfill acme",
      "groundnote extraction backfill acme --expired",
      "groundnote extraction backfill acme --cut --dry-run",
      "groundnote extraction backfill acme --cut",
    ],
  },
  "eval run": {
    usage: ["groundnote eval run [--scope <s>] [--json]"],
    about: "Runs the quality eval set from the service's GROUNDNOTE_EVAL_DIR on copies of the scopes and moves the quality gate (ops socket); exit 0 only when every scope ran green.",
    examples: ["groundnote eval run --scope acme"],
  },
  "eval status": {
    usage: ["groundnote eval status [--json]"],
    about: "Shows red metrics, paused adoption and proactive hints, the last run of each scope and the current profile fingerprint (ops socket); exit 1 while a metric is red.",
    examples: ["groundnote eval status --json"],
  },
  "eval check": {
    usage: ["groundnote eval check --scope <s> --fingerprint <hex> [--json]"],
    about: "Exit 0 only when a green run measured this profile: a changed extractor, prompt, model, ruleset or search goes live only then (ops socket).",
    examples: ["groundnote eval check --scope acme --fingerprint <hex from eval status>"],
  },
  "eval nutzen": {
    usage: ["groundnote eval nutzen [--scope <s>] [--json]"],
    about: "Runs the use watch from the service's GROUNDNOTE_EVAL_DIR/nutzen on copies of the scopes with the configured search stages and prints numbers only (ops socket); exit 0 only when every scope was measured.",
    examples: ["groundnote eval nutzen --scope acme --json"],
  },
  "notion verification": {
    usage: ["groundnote notion verification [--json]"],
    about: "Prints the verification token Notion sent per connector, to enter once when the webhook subscription is created (ops socket).",
    examples: ["groundnote notion verification"],
  },
  "vector-index rebuild": {
    usage: ["groundnote vector-index rebuild --scope <s> [--json]"],
    about: "Queues every rule of the scope for stage b embedding (ops socket); refused with semantic-unavailable while stage b is off or the model is not loaded.",
    examples: ["groundnote vector-index rebuild --scope acme"],
  },
  "vector-index status": {
    usage: ["groundnote vector-index status [--json]"],
    about: "Shows per scope how many rules the stage b index holds for the configured model (ops socket).",
    examples: ["groundnote vector-index status --json"],
  },
  "key create": {
    usage: ["groundnote key create --scope <s> [--json]", "groundnote key create --instance [--json]"],
    about: "Creates an age key under GROUNDNOTE_KEY_DIR and registers its public recipient (ops socket); keep a second copy of the file in a vault.",
    examples: ["groundnote key create --scope acme", "groundnote key create --instance"],
  },
  "key rotate": {
    usage: ["groundnote key rotate --scope <s> [--json]", "groundnote key rotate --instance [--json]"],
    about: "Makes a new age key current; new copies and exports use only it, older states stay readable with the old key until it is discarded.",
    examples: ["groundnote key rotate --scope acme && groundnote backup run && groundnote backup probe --scope acme"],
  },
  "key list": {
    usage: ["groundnote key list [--scope <s>] [--instance] [--json]"],
    about: "Lists key ids, recipients and times, and whether the identity file exists; never an identity.",
    examples: ["groundnote key list --scope acme --json"],
  },
  "key discard": {
    usage: ["groundnote key discard --scope <s> --key <id> --confirm <id> [--json]", "groundnote key discard --instance --key <id> --confirm <id> [--json]"],
    about: "Destroys a rotated key: every copy and export encrypted before its rotation becomes unreadable for good. Needs a passed probe of a copy under the new key (ops socket).",
    examples: ["groundnote key discard --scope acme --key k0123456789ab --confirm k0123456789ab"],
  },
  "sealed chain": {
    usage: [
      "groundnote sealed chain draft <scope> --tier strict|standard --from <recipients.json> [--out <file>] [--json]",
      "groundnote sealed chain submit <scope> <file> [--signature <file.sig>] [--json]",
      "groundnote sealed chain show <scope> [--json]",
      "groundnote sealed chain export <scope> [--out <file> | --stdout] [--json]",
      "groundnote sealed chain pin --scope <s> --instance <name> --remote <[user@]host> | --file <export> [--expect <file>] [--ssh-keygen <path>] [--pin-dir <dir>] [--json]",
      "groundnote sealed chain verify --scope <s> --instance <name> --remote <[user@]host> | --file <export> | --draft --file <draft> [--expect <file>] [--ssh-keygen <path>] [--pin-dir <dir>] [--json]",
    ],
    about:
      "Signed recipient chains of a scope (ops socket): draft writes the next epoch to sign with ssh-keygen -Y sign, submit stores it after the signature check, show lists old and new signers with role and fingerprint, recipients with every holder's signing key and every change, export writes the chain as signed. Answers sealed-off without the sealed block. pin and verify run locally on the operator's machine: they fetch the export over ssh or read it from a file, check every epoch against the local pin store and pin (verify only shows); the instance is --instance and a remote stays bound to it; strict epoch 1 needs every signer, recipient, holder's signing key and kind floor from --expect or typed (own key, age-plugin-se and the holder's key on the device, paper; a fingerprint as its start or whole, with or without SHA256:), an online signer's epoch a holder's confirmation and a typed ja or the changed values; verify --draft --file shows an unsigned draft against the pin before it is signed; a fork is an alarm with exit 3, exit 1 leaves what was pinned before it.",
    examples: [
      "groundnote sealed chain draft acme --tier strict --from recipients.json",
      "groundnote sealed chain submit acme acme-strict-1.json",
      "groundnote sealed chain show acme",
      "groundnote sealed chain pin --scope acme --instance home --remote ops@groundnote.example.org",
    ],
  },
  "sealed create": {
    usage: [
      "groundnote sealed create --scope <s> --kind <k> --subject <entity/<id>|<system>:<key>> --instance <name> [--valid-until <day> --key <file.pub> [--ssh-keygen <path>]] [--pin-dir <dir>] [--json]   (stdin: the value)",
      "groundnote sealed create --scope <s> --kind <k> --subject <entity/<id>|<system>:<key>> --instance <name> --file <path> --media-type <type/subtype> [--valid-until <day>] [--document-date <day>] [--key <file.pub>] [--ssh-keygen <path>] [--pin-dir <dir>] [--json]",
    ],
    about:
      "Seals a value or a document on this machine with an api grant that holds sealed-write: the value comes on stdin (typed without echo at a terminal), never as an argument. Asks the host for the next sid and its sealing head and compares them with the own pin store: a host ahead of the pin is sealed-pin-behind (run sealed chain pin), a host behind the pin is the alarm sealed-host-behind-pin and another hash under a pinned epoch the alarm sealed-chain-fork, standard offered for a kind the pinned strict epoch floors the alarm sealed-host-below-floor, each exit 3 with nothing sealed. Encrypts only to the pinned set, never to one the host sends. A day (--valid-until, --document-date) is signed as SealedDates with --key, a signer key of the pinned strict epoch (Touch ID with Secretive), never in an SSH session, checked against the pin and sent beside the blob; a day without --key and --key without a day are usage errors. After the host stored it, the version's days are pinned in dates.jsonl of the pin store from what was signed here (see sealed dates), then compared with the answer: other days or another ref are the alarm sealed-dates-mismatch with exit 3, the blob stored. With --json every end other than exit 0 prints one line {error, message, stored}; stored is true only after the host stored the blob, with ref (groundnote:sealed/<scope>/<sid>@1) and, for the alarms, reason.",
    examples: ["printf '%s' \"$VALUE\" | groundnote sealed create --scope acme --kind tax-id --subject entity/acme-e0042 --instance home"],
  },
  "sealed dates": {
    usage: ["groundnote sealed dates <groundnote:sealed/<scope>/<sid>@<n>> --instance <name> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]"],
    about:
      "Checks the days of one sealed version on this machine with an api grant that holds read: the host's columns are its word, the signer's SealedDates is checked against the own pin of the strict chain (canonical bytes, instance, version, blob and days, the epochs from the own pins, the signature), and what a first look saw is pinned in dates.jsonl of the pin store, so a later change is an alarm here. Exit codes: 0 bound by a signer (the days shown from the signed bytes; a signer the newest pinned strict epoch no longer names is marked) or no day, as stated by the host (an absent day is never signed); 1 a failed call, sealed-pin-behind (run sealed chain pin) or a pin store code; 2 usage; 3 the alarm sealed-dates-mismatch (reason ref, pin, statement, fields, epoch or signature; also a 404 for a version pinned here) or sealed-instance-mismatch, the pin unchanged; 4 sealed-dates-unbound: a day without a statement, stated by the host (reason client or host, the origin as the host states it). After a host restore that hands out a sid again, remove that line of dates.jsonl by hand once checked from outside the host.",
    examples: ["groundnote sealed dates groundnote:sealed/acme/s0001@1 --instance home"],
  },
  "sealed manifest": {
    usage: [
      "groundnote sealed manifest draft [--out <file>] [--json]",
      "groundnote sealed manifest show [--json]",
      "groundnote sealed manifest submit <file> --signatures <file> [--json]",
      "groundnote sealed manifest verify --file <draft> --instance <name> [--expect <file>] [--pin-dir <dir>] [--json]",
      "groundnote sealed manifest sign --file <draft> --instance <name> --key <file.pub> [--signatures <file>] [--expect <file>] [--pin-dir <dir>] [--ssh-keygen <path>] [--json]",
    ],
    about:
      "The signed integrity manifest of the host (ops socket for draft, show and submit): draft writes the manifest the host drafts from its integrity report and its sealing heads (never overwrites), show prints the newest stored one with its signed scopes, every host string shown as a JSON string (quotes and control characters escaped as \\\" and \\u001b, bidi, zero-width and other invisible characters as [U+XXXX]), submit sends a draft with its signatures file {format: groundnote-sealed-manifest-signatures/1, statement_sha256, signatures: [{scope, signature}]}, each signature made by sign, and raises the alarm sealed-manifest-mismatch (reason answer) when the host names another seq or hash than the draft sent. Every file is read only up to its bound. verify runs on the operator's machine without the socket and checks a draft before anyone signs it: the canonical bytes, the instance, seq exactly one above the own last signed manifest (manifest.json in the pin store's directory of the instance; the same bytes again pass; the same seq with other bytes only as a re-sign after a moved head, every epoch of the own last kept and at least one higher or newly named and pinned here; without one the seq is only the host's word and the full content must be checked entry by entry), per scope and tier the epoch against the own pins (also every scope pinned here that the draft leaves out), and refuses a key or principals file the reporter refused (sshd may read a key the report does not show; on RHEL-like systems the account operator shows root's authorized_keys as refused) as well as a store's overlay directory not root's or traversable by others and every entry of overlays_unguarded; then, with --expect, compares the draft with an expectation file of the own user closed to group and others ({format: groundnote-sealed-manifest-expect/1, instance, image_digest, keys: [{account, fingerprint}], ca_keys: [fingerprint]}; image_digest from the release asset image-digest.txt, the fingerprints from your own keys, never from the host): the digest of the draft's image equal to image_digest, no AuthorizedKeysCommand or AuthorizedPrincipalsCommand other than none, globally or for any login account (sshd accepts keys or certificates through it that no file shows), the SSH key fingerprints of every login account's key files equal as sets and those of TrustedUserCAKeys, the global file and every login account's own, each equal as a set to ca_keys, so a key nobody expected and an expected key that is missing are both the alarm sealed-manifest-mismatch (reason expect); then it shows only the changes against the own last signed manifest, entry by entry per group, every string shown the same way (look-alike letters are shown as they look). sign runs the checks of verify, shows the same, outside any SSH session (sealed-op-forwarded-agent) and only for the scopes whose pinned strict epoch names --key (sealed-operation-signer when none does); it asks ja for the first seq on its own and ja per changed group (sealed-op-declined at the first other answer, nothing signed), signs once with ssh-keygen -Y sign -n groundnote-sealed-manifest from the trusted --ssh-keygen (default /usr/bin/ssh-keygen), checks the signature for every scope (the holders' signing keys of every scope pinned here count for none) before anything is written, then under manifest.lock of the instance (sealed-pin-store-busy) keeps the draft as the own last signed manifest and adds the signature to the signatures file (default <draft>.signatures.json beside the draft), one entry per scope as the host takes it: the same key replaces its entry, a scope signed by another key, a file of another draft or more than 512 entries are refused before anything is asked; signers of other scopes run sign one after another on the same file. A draft after 409 sealed-head-moved is checked against the pins here like any other and signed as a re-sign of the same seq (an epoch higher or newly named, none lower or left out). An at in the future of this clock is refused with sealed-statement-future, exit 1, before anything is asked. sign counts only the signatures it checked itself and names the entries of other signers in the file as not checked here (--json: count and not_checked_here). Exit codes: 0 checked or signed; 1 a failed call, sealed-pin-behind (run sealed chain pin), sealed-operation-signer, sealed-op-declined, sealed-op-sign-failed, sealed-op-forwarded-agent, sealed-statement-future, sealed-expect-invalid, sealed-expect-permissions, sealed-head-moved on submit (draft anew and sign the new draft, which sign checks against the pins here first) or a pin store code; 2 usage; 3 an alarm: sealed-chain-fork (also a 409 of submit: sign nothing again), sealed-host-behind-pin, sealed-instance-mismatch, sealed-manifest-seq, sealed-manifest-mismatch (reason refused, store, expect or answer) or a draft that does not parse.",
    examples: ["groundnote sealed manifest draft", "groundnote sealed manifest verify --file manifest-4.json --instance home --expect expect.json", "groundnote sealed manifest sign --file manifest-4.json --instance home --key ~/.ssh/id_ed25519.pub"],
  },
  "sealed op": {
    usage: [
      "groundnote sealed op new --scope <s> --purpose <code> [--note <text>] --ref <ref> [--ref …] --requester <grant> [--requester …] --sink <sink> [--sink …] --max-releases <n> --not-after <instant> [--json]",
      "groundnote sealed op show <op> --scope <s> [--json]",
      "groundnote sealed op sign <op> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]",
      "groundnote sealed op revoke <op> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]",
    ],
    about:
      "The signer tool for operations, on the signer's own machine with an api grant that holds sealed-release. new drafts through the host, which sets kind, subject and labels; show prints the stored statement as the host stores it. sign fetches the draft and refuses bytes that are not canonical, a ref outside the scope, a not_after more than 7 days after this clock or created_at and a created_at in the future (sealed-operation-lifetime), the redaction marker as label (sealed-op-label-redacted), a sid you locked or deleted (sealed-op-sid-revoked), a scope without a pinned strict epoch (sealed-pin-behind) and a key outside it (sealed-operation-signer); another instance is the alarm sealed-instance-mismatch with exit 3. Like sealed create it asks the host's sealing head for every kind of the operation (the grant needs sealed-write too) and signs only where it equals the pin: a host ahead is sealed-pin-behind, a host behind the pin sealed-host-behind-pin, another hash sealed-chain-fork and standard offered for a kind the pinned strict epoch floors sealed-host-below-floor, each an alarm with exit 3. It then shows only the signed values, control and bidi characters made visible as [U+XXXX], requesters as stated by the host, the bound over the releasing holders of the pinned chains and not_after in UTC and Europe/Berlin, asks ja and signs with ssh-keygen -Y sign -n groundnote-sealed-op (--key: the .pub of a key in the local agent such as Secretive, or a key file), never in an SSH session (read from SSH_CONNECTION and SSH_CLIENT: a guard against a slip, no boundary). revoke signs a revoke-op, keeps it under sealed-signer/<instance>/<scope>/ beside the pins, sends it straight to every holder with a signing_key of the pinned chains (addresses from sealed-signer/<instance>/direct.json, {v: 1, holders: [{holder, url}]} with url http://<ip>:<port>, 0600 in 0700 directories, written by you, never by the host) and only then to the host; a failed host call still shows the holders' receipts first. The loud warning sealed-revoke-unreceipted names every holder without a valid receipt (no-address, unreachable, busy, refused, mismatch, or signer-state with its code when direct.json cannot be read or is too open (sealed-signer-state-corrupt, sealed-signer-state-read, a pin store code) or a receipt cannot be kept (sealed-signer-state-write, sealed-pin-store-busy); the host is asked anyway) and the holder stop (groundnote keyholder stop on that holder's machine); --json: receipts_missing.",
    examples: ["groundnote sealed op sign op-abcdef123456 --scope acme --instance home --key ~/.ssh/signer.pub"],
  },
  "sealed revocations": {
    usage: [
      "groundnote sealed revocations status --scope <s> --instance <name> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]",
      "groundnote sealed revocations resend --holder <h-id> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]",
    ],
    about:
      "Receipts of your revocations over the direct path, on the signer's own machine, holder addresses from sealed-signer/<instance>/direct.json (never from the host). A receipt or holder state counts only when it verifies against that holder's signing_key in the pinned chains and names your instance, scope, holder and revocation (or nonce), else sealed-receipt-mismatch; receipts are kept in receipts.jsonl beside revocations.jsonl. status probes every holder with a signing_key of the pinned chains with a fresh nonce for its current state and counts, per own revocation, only receipts naming that state: a new state of a holder makes every revocation missing for it again, a failed probe makes it missing although receipts exist. It says per holder whether a list for its current state was receipted. resend probes one holder, sends it every own revocation, then shows, signs (Touch ID; ssh-keygen -Y sign -n groundnote-sealed-revocation-list, never in an SSH session) and sends the SealedRevocationList for the probed state, checked against the pinned strict epoch first; run it for every holder a newly pinned epoch adds and for a holder whose state is new. Exit codes: 0 every holder receipted (status) or the list receipted (resend); 1 the warning sealed-revoke-unreceipted naming the holders and the holder stop (groundnote keyholder stop on that holder's machine), sealed-receipt-mismatch, a refusal of the holder (sealed-direct-refused, sealed-direct-busy, sealed-revocation-list-state, sealed-revocation-list-incomplete), sealed-pin-behind, sealed-operation-signer, sealed-op-forwarded-agent, sealed-op-sign-failed or a pin store code; 2 usage.",
    examples: ["groundnote sealed revocations status --scope acme --instance home", "groundnote sealed revocations resend --holder h-mini0001 --scope acme --instance home --key ~/.ssh/signer.pub"],
  },
  "sealed setup-check": {
    usage: ["groundnote sealed setup-check --host <[user@]host> --instance <name> [--pin-dir <dir>] [--json]"],
    about:
      "Checks the operator's own machine before the root-session push is relied on, without the service, the ops socket or a connection to the host. Refuses an ssh configuration that forwards the agent to the host: ssh -G with --host resolves ~/.ssh/config without connecting, and any ForwardAgent value other than no (yes, a socket path, a variable) is sealed-forward-agent, as is an ssh -G that gives no single value. Refuses a signer key of any pinned strict epoch of the instance that also stands in a key file (authorized_keys) of a login account of the own last signed manifest (manifest.json in the pin store's directory of the instance), so no login ever uses the signer key: sealed-signer-in-authorized-keys, naming the key, its scopes and epochs, the account and the file. The host's keys come only from that signed manifest, never from the host over ssh; without an own last signed manifest or without a pinned strict chain the second check does not run and says so. Exit codes: 0 both checks passed; 1 the second check could not run, or a pin store code; 2 usage; 3 a refusal. --json: {instance, host, forward_agent, manifest_seq, refused: [{code, message}], unchecked: [text]}.",
    examples: ["groundnote sealed setup-check --host admin@192.0.2.10 --instance home"],
  },
  "keyholder enroll": {
    usage: [
      "groundnote keyholder enroll start --holder <h-id> --kind always-on|interactive --recipient <age1…> --auth-key <file.pub> [--out <dir>] [--json]",
      "groundnote keyholder enroll answer <challenge.json> [--out <file>] [--json]   (stdin: age -d -i <identity> <h-id>-enroll.age)",
      "groundnote keyholder enroll finish <challenge.json> --nonce <file> [--signature <file.sig>] [--json]",
    ],
    about:
      "Registers a key holder on the host (ops socket) after it proved both keys: start writes the challenge <h-id>-enroll.json and the blob <h-id>-enroll.age (into --out <dir>, refusing before it asks the host if one of them or <h-id>-enroll.nonce exists); copy both to the holder's machine into one directory; there, with a fresh identity, answer takes the decrypted blob on stdin, shows holder, instance and fingerprints and writes <h-id>-enroll.nonce beside the challenge (or to answer --out <file>) only when it is exactly the nonce whose SHA-256 the challenge names (else sealed-enroll-blob-mismatch, nothing written: a swapped blob never leaves the machine); sign the challenge there with ssh-keygen -Y sign -n groundnote-sealed-enroll and the auth key (<h-id>-enroll.json.sig); copy <h-id>-enroll.nonce and <h-id>-enroll.json.sig back beside the challenge on the host; finish checks the nonce the same way and sends signature and nonce within fifteen minutes of start. A challenge is used once, also by a failed finish. Recovery holders are never registered (sealed-holder-recovery). Answers sealed-off without the sealed block.",
    examples: [
      "groundnote keyholder enroll start --holder h-mini0001 --kind always-on --recipient age1… --auth-key mini-auth.pub",
      "age -d -i mini-enroll.key h-mini0001-enroll.age | groundnote keyholder enroll answer h-mini0001-enroll.json",
      "groundnote keyholder enroll finish h-mini0001-enroll.json --nonce h-mini0001-enroll.nonce",
    ],
  },
  "keyholder disable": {
    usage: ["groundnote keyholder disable <h-id> [--json]"],
    about: "Revokes a key holder once, setting revoked_at (a second time answers sealed-holder-revoked; named disable like grants disable, AT6); the chains drop it only by a new signed epoch. Answers sealed-off without the sealed block.",
    examples: ["groundnote keyholder disable h-mini0001"],
  },
  "keyholder list": {
    usage: ["groundnote keyholder list [--json]"],
    about:
      "Lists the registered key holders with kind, status and the fingerprints of recipient and auth key; no key and no nonce. Shows the key-holder channel (off, closed with its code, or open with its address and the SPKI pin) and per holder what the channel saw since the service started: last contact, peer address, machine, process and state id of its hello, and whether it looks like the host's machine or like two processes. Answers sealed-off without the sealed block.",
    examples: ["groundnote keyholder list --json"],
  },
  "keyholder channel": {
    usage: ["groundnote keyholder channel init [--force] [--json]"],
    about:
      "Writes the key-holder channel's TLS key (ECDSA P-256) and its self-signed certificate into <GROUNDNOTE_KEY_DIR>/channel/ (0700, files 0600), without the service, which only reads them; prints the SHA-256 of the certificate's public key, the pin every holder's file names. An existing pair stays (sealed-channel-tls-exists) unless --force, since a new key means a new pin on every holder. Restart the service to open the channel.",
    examples: ["groundnote keyholder channel init"],
  },
  "keyholder run": {
    usage: ["groundnote keyholder run --config <groundnote-holder.json>"],
    about:
      "Runs the always-on holder on its own machine, as the holder user: holds the lock of state_dir (sealed-holder-state-busy while another run holds it), checks its rights (sealed-holder-state-permissions), starts fresh in an empty state_dir and refuses a corrupt one (sealed-holder-state-corrupt), pins the host's channel key (sealed-channel-key-mismatch), says hello, pins its chains, watches stop.d/, sends notifier events and the heartbeat. Only with the release block (test instance, guide holder-release.md) it asks the host for release requests and releases them. Ends on SIGTERM.",
    examples: ["groundnote keyholder run --config ~/holder/groundnote-holder.json"],
  },
  "keyholder first-use": {
    usage: ["groundnote keyholder first-use --config <file> --scope <s> --expect <file> [--json]"],
    about:
      "Bootstraps a scope's strict chain on the holder after the comparison with the expectation file of sealed chain export (groundnote-sealed-expect/1), then pins what follows as run does. A mismatch is sealed-first-use-mismatch (exit 3) and pins nothing. Takes the lock: stop the service first.",
    examples: ["groundnote keyholder first-use --config ~/holder/groundnote-holder.json --scope acme --expect acme.expect.json"],
  },
  "keyholder stop": {
    usage: ["groundnote keyholder stop --config <file> --reason <text> [--json]"],
    about:
      "Sets the holder stop: adds a file to state_dir/stop.d/, whether or not run holds the lock, and never answers sealed-holder-state-busy. The running holder sees it at its next gate and releases and re-seals nothing until resume. Run it as the holder user: a stop written as root stops too, but the holder then refuses to start until root removes it.",
    examples: ["groundnote keyholder stop --config ~/holder/groundnote-holder.json --reason \"host looks changed\""],
  },
  "keyholder resume": {
    usage: ["groundnote keyholder resume --config <file> [--json]"],
    about:
      "Lifts the holder stop and the fresh state, only while the service is stopped (sealed-holder-state-busy otherwise): removes exactly the stop files it read, so a stop added meanwhile stays. Out of a fresh state it refuses while a served scope has no SealedRevocationList for the current state id (sealed-holder-fresh-unlisted).",
    examples: ["groundnote keyholder resume --config ~/holder/groundnote-holder.json"],
  },
  "keyholder reset-state": {
    usage: ["groundnote keyholder reset-state --config <file> [--json]"],
    about:
      "After every restore of state_dir: keeps the files and writes a new state id, created_at now and fresh true, so the rules of the fresh state apply. Takes the lock: stop the service first.",
    examples: ["groundnote keyholder reset-state --config ~/holder/groundnote-holder.json"],
  },
  restore: {
    usage: ["groundnote restore --to <path> --scope <s> [--from litestream|copy] [--journal <path>] [--accept-lost-tombstones] [--json]", "groundnote restore --ops --to <path> [--from litestream|copy] [--journal <path>] [--accept-lost-tombstones] [--json]"],
    about: "Restores a scope from its backup into a new file, with checks and the journal's tombstones; needs no service. Without a journal newer than the restored state it refuses, unless --accept-lost-tombstones. --ops brings ops.sqlite back the same way, with its schema compared.",
    examples: ["groundnote restore --to /tmp/acme-restored.sqlite --scope acme --from copy", "groundnote restore --ops --to /tmp/ops-restored.sqlite"],
  },
  doctor: {
    usage: ["groundnote doctor [--json]"],
    about: "Checks the installation (files, ops socket, API, backups) and prints one finding per check; any fail exits 3.",
    examples: ["groundnote doctor", "groundnote doctor --json | jq '.checks[] | select(.status == \"fail\")'"],
  },
  "config path": { usage: ["groundnote config path [--json]"], about: "Prints the path of cli.json (stdout).", examples: ["groundnote config path"] },
  "config show": { usage: ["groundnote config show [--json]"], about: "Tells where credentials come from, never showing them.", examples: ["groundnote config show --json"] },
  "config init": {
    usage: ["groundnote config init --url <url> (--token-stdin | --api-access-jwt-stdin | --access-jwt-stdin) [--json]"],
    about: "Creates cli.json (mode 600) with one credential read from stdin only; never overwrites. --json: {path, credential}.",
    examples: ["printf '%s\\n' \"$NEW_TOKEN\" | groundnote config init --url https://groundnote.example.org --token-stdin"],
  },
  serve: { usage: ["groundnote serve"], about: "Runs the service (public listener and ops socket).", examples: ["groundnote serve"] },
  version: { usage: ["groundnote version [--json]"], about: "Prints the CLI version (stdout); groundnote --version and -V do the same.", examples: ["groundnote version", "groundnote --version"] },
};

const FOOTER = `
credentials: GROUNDNOTE_URL with GROUNDNOTE_API_TOKEN or GROUNDNOTE_API_ACCESS_JWT (export: GROUNDNOTE_ACCESS_JWT),
  else cli.json (groundnote config path); ops commands: GROUNDNOTE_DATA_DIR and GROUNDNOTE_OPS_TOKEN; key and restore: GROUNDNOTE_KEY_DIR.
stdout carries only --json answers, a new service token once, and the bare values of version, config path, approvals open.
exit codes: 0 ok, 1 error (code on stderr), 2 usage, 3 a check failed, 4 sealed dates only: the days are stated by the host
details: groundnote help <command> or groundnote <command> --help
`;

const OVERVIEW_EXAMPLES = [
  'groundnote search "Haken in RAL 9005, tiefschwarz" --scope acme',
  "groundnote get acme-0012",
  "groundnote sources add --scope acme --body mail.json",
  "groundnote grants add --kind person --email anna@example.org --scope acme --rights read,propose",
  "groundnote doctor",
  "groundnote backup nightly --json",
];

/** The first sentence of a help text: one line per command in the overview. */
function summary(about: string): string {
  return /^.*?\.(?=\s|$)/.exec(about)?.[0] ?? about;
}

/** `groundnote help`, `--help`, no argument: every command with one line, a few examples, the conventions. */
export function generalHelp(): string {
  const names = [...Object.keys(HELP)];
  const width = Math.max(...names.map((n) => n.length));
  const commands = names.map((name) => `  ${name.padEnd(width)}  ${summary(HELP[name]?.about ?? "")}`);
  return `usage: groundnote <command> [flags] [--json]\n\ncommands:\n${commands.join("\n")}\n\nexamples:\n${OVERVIEW_EXAMPLES.map((e) => `  ${e}`).join("\n")}\n${FOOTER}`;
}

export function commandHelp(name: string): string | undefined {
  const help = HELP[name];
  if (help === undefined) return undefined;
  return `usage:\n${help.usage.map((u) => `  ${u}`).join("\n")}\n\n${help.about}\n\nexamples:\n${help.examples.map((e) => `  ${e}`).join("\n")}\n`;
}
