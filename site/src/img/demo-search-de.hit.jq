# Prints the first hit of a /v1/search response as a short German text block.
# Same fields as examples/demo/hit.jq; machine values such as "ran" stay as the API sends them.
(.bundles[0].head) as $h
| "Stufen  \(.stages | to_entries | map("\(.key) \(.value.state)") | join(", "))",
  "Regel   \($h.title)",
  "Gesagt  \($h.date[:10]) von \($h.speaker), Minute \($h.source.timestamp)",
  "Quelle  \($h.source.id | sub("^jamie:"; "Besprechung "))",
  "Zitat   \"\($h.source.quote)\"",
  "Treffer \($h.found_via | join(", "))"
