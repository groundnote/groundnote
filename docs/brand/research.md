# README research

Notes taken on 2026-11-06 before rewriting the README. Sources are the raw README files of each
project (`https://raw.githubusercontent.com/<org>/<repo>/HEAD/README.md`), read as Markdown, not
the rendered page. Line counts are counted from those files. Biome is missing because its raw
README came back empty.

| Project | Hero | Pitch under the title | Badges | Demo | Quickstart |
|---|---|---|---|---|---|
| [stablyai/orca](https://github.com/stablyai/orca) | centred 64 px icon and title | "Run Claude Code, Codex, and any other coding agent in parallel, each in its own worktree." | 6 | one large screenshot, then one image per feature | download link, then per-OS commands |
| [astral-sh/uv](https://github.com/astral-sh/uv) | plain `# uv` | "An extremely fast Python package and project manager, written in Rust." | 3 | benchmark chart in a `<picture>` with a dark variant | `curl … \| sh` |
| [honojs/hono](https://github.com/honojs/hono) | centred title image | "a small, simple, and ultrafast web framework built on Web Standards" | 11 | an 8-line code sample | `npm create hono@latest` |
| [excalidraw/excalidraw](https://github.com/excalidraw/excalidraw) | cover image in `<picture>` with a dark source | "An open source virtual hand-drawn style whiteboard." | 6 | the cover; the live app is the demo | `npm install …` |
| [supabase/supabase](https://github.com/supabase/supabase) | logo with `#gh-light-mode-only` / `#gh-dark-mode-only` | "Supabase is the Postgres development platform." | 6 | dashboard screenshot | none; links to self-hosting docs |
| [zed-industries/zed](https://github.com/zed-industries/zed) | plain `# Zed` | "a high-performance, multiplayer code editor" | 2 | none | download link |
| [tailscale/tailscale](https://github.com/tailscale/tailscale) | plain `# Tailscale` | "Private WireGuard® networks made easy" | 0 | none | link to packages |
| [charmbracelet/gum](https://github.com/charmbracelet/gum) | 450 px logo | "A tool for glamorous shell scripts." | 3 | GIF directly under the pitch, with a link to the script that made it | tutorial before install |
| [charmbracelet/vhs](https://github.com/charmbracelet/vhs) | logo with the GitHub light/dark fragments | "Write terminal GIFs as code for integration testing and demoing your CLI tools." | 3 | GIF directly under the pitch, with a link to its tape | tutorial before install |

## What we take from it

- **One sentence under the logo, no preamble.** Every project above does this. Ours names the
  thing (an MCP server you host) and what it keeps (rules with source and date).
- **Light and dark logo through `<picture>` and `prefers-color-scheme`.** Excalidraw and uv use
  it; it also works outside github.com, unlike the `#gh-*-mode-only` fragments.
- **Few badges.** Two to six is the common range; Tailscale has none. We show licence, CI and
  status, nothing about downloads or stars before there is a release.
- **A demo in the first screen.** Gum and vhs put a recording right under the pitch and link to
  how it was made. We do the same with an animated SVG of a real search, and say that the data is
  invented.
- **The quickstart is one block.** Nobody leads with a tutorial except the Charm tools. Docker is
  rare as the first step, but Groundnote is a server: until there is a published image, the
  shortest honest path is clone, build, one config file, `docker run` and two CLI calls, all in
  one block.
- **Architecture pictures are rare.** Only Supabase has one, placed after the basics. We keep
  ours short: one picture each for the flow, the search and the data model, each under its own
  heading so a reader can skip them.
- **Long reference material moves to docs.** Hono (84 lines) and Zed (48) link out; uv and Orca
  stay near 320 lines. The old README was 230 lines with a full configuration table; the
  table moves to `docs/configuration.md`.
- **Say what the repository does and does not contain.** Tailscale opens with this. For us it is
  the status section: what is built, what is not.
