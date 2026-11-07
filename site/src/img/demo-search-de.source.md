# Raw run behind `demo-search-de.svg`

The German terminal recording replays this run. It is a real search against a local instance
started from this repository's source tree in dev-token mode, on 2026-11-06. All data is invented:
the meeting, Mara, the rule and the customer question. Tokens are not recorded.

## Instance

`groundnote.json`:

```json
{
  "instance": "local",
  "zone": "Europe/Berlin",
  "public_url": "http://127.0.0.1:8794",
  "scopes": [{ "name": "werkstatt", "providers_allowed": [] }],
  "search": {
    "synonyms": [["mattschwarz", "ral 9005"]],
    "semantic": { "enabled": false },
    "reranker": { "enabled": false }
  },
  "backup": { "kind": "copy", "directory": "./backups", "deadman_url": "https://example.org/ping" }
}
```

Started with `tsx src/ops/cli.ts serve` (the command behind `pnpm dev`), then:

```sh
groundnote scope create werkstatt
groundnote grants add --kind person --email you@example.org --scope werkstatt --rights read,propose,decide
GN_FEED="$(groundnote grants add --kind service --scope werkstatt --rights read,propose)"
GN_TOKEN="$(groundnote grants add --kind service --scope werkstatt --rights read)"
```

## Source, proposal, approval

`POST /v1/sources` with `$GN_FEED` answered 201:

```json
{
  "scope": "werkstatt",
  "source": { "kind": "jamie", "id": "jamie:werkstatt-wochentermin-2026-03-12",
    "title": "Werkstatt-Wochentermin", "occurred_at": "2026-03-12T08:00:00Z", "sender": null,
    "link": "https://example.org/besprechungen/werkstatt-wochentermin-2026-03-12" },
  "segments": [
    { "start_s": 412, "speaker": "Jonas", "text": "Was machen wir mit den schwarzen Rahmen aus Auftrag 114?" },
    { "start_s": 436, "speaker": "Mara", "text": "Mattschwarze Rahmen brauchen zwei Tage länger im Ofen." }
  ],
  "attachments": []
}
```

Response:

```json
{"created":true,"id":"jamie:werkstatt-wochentermin-2026-03-12"}
```

`POST /v1/proposals` with `$GN_FEED` answered 201:

```json
{
  "scope": "werkstatt", "kind": "rule",
  "statement": "Mattschwarz: zwei Ofentage mehr, mindestens eine Woche zusagen.",
  "source": { "kind": "jamie", "id": "jamie:werkstatt-wochentermin-2026-03-12",
    "quote": "Mattschwarze Rahmen brauchen zwei Tage länger im Ofen.", "timestamp_s": 436,
    "link": "https://example.org/besprechungen/werkstatt-wochentermin-2026-03-12" },
  "said_at": "2026-03-12T08:07:16Z", "speaker": "Mara", "relations": [],
  "keywords": ["Rahmen", "mattschwarz", "Lackierung"], "valid_from": "2026-03-12", "supersedes": null
}
```

Response:

```json
{"ref":"rule/werkstatt-0001@1","status":"proposed","quote_check":{"checked":true},"possible_duplicates":[],"approval_url":"http://127.0.0.1:8794/approval/rules/werkstatt-0001","adoption":"review","valid":false,"marking":null,"reasons":["external-sensitive","mode"]}
```

Approval: a session from `POST /approval/login`, then the form on `/approval/rules/werkstatt-0001`,
which posts `decision=confirm`, `version=1` and its CSRF token to
`POST /v1/rules/werkstatt-0001/decision`. It answered 303 and the rule moved to version 2,
`confirmed`, adoption by a person.

## Search

```sh
curl -s localhost:8794/v1/search \
  -H "authorization: Bearer $GN_TOKEN" \
  --json '{"scopes":["werkstatt"],
  "text":"Könnt ihr meinen Rahmen bis Freitag in RAL 9005 lackieren?"}' \
  | jq -r -f demo-search-de.hit.jq
```

Output, as shown in the recording:

```text
Stufen  a ran, b off, c off
Regel   Mattschwarz: zwei Ofentage mehr, mindestens eine Woche zusagen.
Gesagt  2026-03-12 von Mara, Minute 7:16
Quelle  Besprechung werkstatt-wochentermin-2026-03-12
Zitat   "Mattschwarze Rahmen brauchen zwei Tage länger im Ofen."
Treffer lackieren, mattschwarz, rahmen
```

The filter is `demo-search-de.hit.jq` next to this file. The JSON response:

```json
{
  "search_id": "2662922f-d780-4fcf-9faf-be3351d2dc0a",
  "scopes": [
    "werkstatt"
  ],
  "stages": {
    "a": {
      "state": "ran",
      "duration_ms": 3,
      "reason": null
    },
    "b": {
      "state": "off",
      "duration_ms": null,
      "reason": "disabled in config"
    },
    "c": {
      "state": "off",
      "duration_ms": null,
      "reason": "disabled in config"
    }
  },
  "query": {
    "terms": [
      "ral9005",
      "rahmen",
      "freitag",
      "ral",
      "9005",
      "lackieren"
    ],
    "variants": {
      "9005": [
        "9005"
      ],
      "ral9005": [
        "ral9005"
      ],
      "rahmen": [
        "rahmen",
        "rahm"
      ],
      "freitag": [
        "freitag"
      ],
      "ral": [
        "ral"
      ],
      "lackieren": [
        "lackieren",
        "lackier",
        "lacki",
        "lackierung"
      ],
      "~ral 9005": [
        "mattschwarz"
      ]
    }
  },
  "bundles": [
    {
      "head": {
        "ref": "rule/werkstatt-0001@2",
        "kind": "rule",
        "date": "2026-03-12T08:07:16Z",
        "title": "Mattschwarz: zwei Ofentage mehr, mindestens eine Woche zusagen.",
        "excerpt": "Mattschwarze Rahmen brauchen zwei Tage länger im Ofen.",
        "link": "https://example.org/besprechungen/werkstatt-wochentermin-2026-03-12",
        "scope": "werkstatt",
        "status": "confirmed",
        "unconfirmed": false,
        "adoption": {
          "kind": "person",
          "at": "2026-11-06T20:18:10.984Z",
          "source": "jamie:werkstatt-wochentermin-2026-03-12",
          "marking": null
        },
        "valid_from": "2026-03-12",
        "valid_until": null,
        "superseded_by": null,
        "last_reviewed_at": "2026-11-06T20:18:10.984Z",
        "age_days": 0,
        "recheck": null,
        "source": {
          "kind": "jamie",
          "id": "jamie:werkstatt-wochentermin-2026-03-12",
          "quote": "Mattschwarze Rahmen brauchen zwei Tage länger im Ofen.",
          "timestamp": "7:16",
          "link": "https://example.org/besprechungen/werkstatt-wochentermin-2026-03-12"
        },
        "speaker": "Mara",
        "relations": [],
        "rank": {
          "a": 3.1806,
          "b": null,
          "rrf": null,
          "reranker": null
        },
        "found_via": [
          "lackieren",
          "mattschwarz",
          "rahmen"
        ],
        "coverage": 0.232,
        "matched_terms": 2,
        "entities": []
      },
      "groups": [
        {
          "kind": "source",
          "count": 1,
          "entries": [
            {
              "ref": "source/jamie:werkstatt-wochentermin-2026-03-12",
              "kind": "meeting",
              "date": "2026-03-12T08:00:00Z",
              "title": "Werkstatt-Wochentermin",
              "excerpt": null,
              "link": "https://example.org/besprechungen/werkstatt-wochentermin-2026-03-12",
              "origin": "deterministic",
              "proposed": false,
              "adoption": null
            }
          ],
          "more": 0
        }
      ],
      "line": "Rule from 2026-03-12: Mattschwarz: zwei Ofentage mehr, mindestens eine Woche zusagen. — with 1 meeting; last reviewed 0 days ago"
    }
  ],
  "abstained": null
}
```
