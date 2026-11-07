# Prints the first hit of a /v1/search response as a short text block.
(.bundles[0].head) as $h
| "stages  \(.stages | to_entries | map("\(.key) \(.value.state)") | join(", "))",
  "rule    \($h.title)",
  "said    \($h.date[:10]) by \($h.speaker), minute \($h.source.timestamp)",
  "source  \($h.source.id | sub("^jamie:"; "meeting "))",
  "quote   \"\($h.source.quote)\"",
  "via     \($h.found_via | join(", "))"
