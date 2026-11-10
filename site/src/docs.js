// Progressive additions to the documentation pages: copy buttons on code, the search dialog and
// the marker for the current section in the contents rail. Every page works without this file.
// It runs in the browser, while the lint setup of site/ assumes Node.
/* global document, window, IntersectionObserver */
(() => {
  const root = document.documentElement;
  const docs = document.querySelector(".docs");
  if (!docs) return;
  root.classList.add("js");

  // The page list scrolls on its own; the open page is shown without moving the window.
  const side = docs.querySelector(".docs-side");
  const here = side?.querySelector('[aria-current="page"]');
  if (here && here.offsetTop + here.offsetHeight > side.clientHeight) {
    side.scrollTop = here.offsetTop - side.clientHeight / 3;
  }

  // Copy buttons. A button that renames itself is not always read out, so a status line says it.
  const said = document.createElement("p");
  said.className = "visually-hidden";
  said.setAttribute("role", "status");
  docs.append(said);
  for (const block of docs.querySelectorAll(".prose .code")) {
    let headRow = block.querySelector(".code-head");
    if (!headRow) {
      headRow = document.createElement("div");
      headRow.className = "code-head";
      block.prepend(headRow);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.textContent = docs.dataset.copy;
    let reset;
    button.addEventListener("click", async () => {
      clearTimeout(reset);
      try {
        await navigator.clipboard.writeText(block.querySelector("code").textContent);
        button.textContent = docs.dataset.copied;
        button.classList.add("done");
      } catch {
        button.textContent = docs.dataset.copyFailed;
      }
      said.textContent = button.textContent;
      reset = setTimeout(() => {
        button.textContent = docs.dataset.copy;
        button.classList.remove("done");
        said.textContent = "";
      }, 2000);
    });
    headRow.append(button);
  }

  // Search
  const dialog = document.querySelector("dialog.search");
  if (dialog && typeof dialog.showModal === "function") {
    const input = dialog.querySelector("input");
    const status = dialog.querySelector(".search-status");
    const list = dialog.querySelector(".search-results");
    const text = dialog.dataset;
    const SHOWN = 20;
    let index = null;
    let loading = null;

    const load = () => {
      loading ??= fetch(text.index)
        .then((response) => {
          if (!response.ok) throw new Error(String(response.status));
          return response.json();
        })
        .then((entries) => {
          index = entries.map((e) => ({ ...e, hay: `${e.p} ${e.h} ${e.x} ${e.w}`.toLowerCase(), body: `${e.x} ${e.w}`.toLowerCase() }));
          run();
        })
        .catch(() => {
          loading = null;
          status.textContent = text.failed;
        });
      return loading;
    };

    const terms = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

    const score = (entry, words, phrase) => {
      const heading = entry.h.toLowerCase();
      const page = entry.p.toLowerCase();
      // Guides answer "how do I"; the design documents behind them come second.
      let points = (heading.includes(phrase) ? 20 : 0) + (entry.u.startsWith("guide/") ? 8 : 0);
      for (const word of words) {
        if (heading.includes(word)) points += 10;
        if (page.includes(word)) points += 6;
        points += Math.min(entry.body.split(word).length - 1, 5);
      }
      return points;
    };

    // Builds the snippet from text nodes and <mark> elements, never from HTML strings.
    const highlighted = (value, words) => {
      const fragment = document.createDocumentFragment();
      const lower = value.toLowerCase();
      let at = 0;
      while (at < value.length) {
        let next = -1;
        let length = 0;
        for (const word of words) {
          const found = lower.indexOf(word, at);
          if (found !== -1 && (next === -1 || found < next)) {
            next = found;
            length = word.length;
          }
        }
        if (next === -1) break;
        fragment.append(value.slice(at, next));
        const mark = document.createElement("mark");
        mark.textContent = value.slice(next, next + length);
        fragment.append(mark);
        at = next + length;
      }
      fragment.append(value.slice(at));
      return fragment;
    };

    const snippet = (entry, words) => {
      const lower = entry.x.toLowerCase();
      const first = Math.max(0, ...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0).slice(0, 1));
      const back = Math.max(0, first - 50);
      // Start the snippet at a word, not in the middle of one.
      const start = back === 0 ? 0 : entry.x.indexOf(" ", back) + 1 || back;
      const cut = entry.x.slice(start, start + 170);
      return `${start > 0 ? "… " : ""}${cut}${start + 170 < entry.x.length || entry.w ? " …" : ""}`;
    };

    const render = (hits, words) => {
      list.replaceChildren(
        ...hits.map((entry) => {
          const item = document.createElement("li");
          const link = document.createElement("a");
          link.href = `${text.base}${entry.u}`;
          const title = document.createElement("span");
          title.className = "result-title";
          title.append(highlighted(entry.h, words));
          link.append(title);
          if (entry.h !== entry.p) {
            const page = document.createElement("span");
            page.className = "result-page";
            page.textContent = entry.p;
            link.append(page);
          }
          if (entry.x) {
            const body = document.createElement("span");
            body.className = "result-text";
            body.append(highlighted(snippet(entry, words), words));
            link.append(body);
          }
          link.addEventListener("click", () => dialog.close());
          item.append(link);
          return item;
        }),
      );
    };

    function run() {
      const query = input.value.trim();
      const words = terms(query);
      if (words.length === 0) {
        list.replaceChildren();
        status.textContent = text.hint;
        return;
      }
      if (!index) {
        status.textContent = text.loading;
        return;
      }
      const phrase = words.join(" ");
      const found = index
        .filter((entry) => words.every((word) => entry.hay.includes(word)))
        .map((entry) => ({ entry, points: score(entry, words, phrase) }))
        .sort((a, b) => b.points - a.points);
      const hits = found.slice(0, SHOWN).map(({ entry }) => entry);
      render(hits, words);
      if (found.length === 0) status.textContent = text.empty.replace("%s", query);
      else if (found.length === 1) status.textContent = text.one;
      else if (found.length <= SHOWN) status.textContent = text.many.replace("%d", String(found.length));
      else status.textContent = text.more.replace("%d", String(found.length)).replace("%n", String(SHOWN));
    }

    const open = () => {
      if (dialog.open) return;
      dialog.showModal();
      input.select();
      run();
      load();
    };

    for (const trigger of document.querySelectorAll("[data-search]")) {
      trigger.setAttribute("role", "button");
      trigger.setAttribute("aria-haspopup", "dialog");
      trigger.addEventListener("click", (event) => {
        event.preventDefault();
        open();
      });
    }
    dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
    // A click on the backdrop lands on the dialog element itself.
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    input.addEventListener("input", run);

    const links = () => [...list.querySelectorAll("a")];
    dialog.addEventListener("keydown", (event) => {
      const all = links();
      const at = all.indexOf(document.activeElement);
      if (event.key === "ArrowDown" && all.length > 0) {
        event.preventDefault();
        all[Math.min(at + 1, all.length - 1)].focus();
      } else if (event.key === "ArrowUp" && at !== -1) {
        event.preventDefault();
        (at === 0 ? input : all[at - 1]).focus();
      } else if (event.key === "Enter" && document.activeElement === input && all.length > 0) {
        event.preventDefault();
        all[0].click();
      }
    });

    document.addEventListener("keydown", (event) => {
      const typing = event.target.closest?.("input, textarea, select, [contenteditable]");
      const shortcut = (event.key === "k" && (event.metaKey || event.ctrlKey)) || (event.key === "/" && !typing);
      if (!shortcut || dialog.open) return;
      event.preventDefault();
      open();
    });
  }

  // The rail marks the section that is at the top of the screen.
  const rail = document.querySelector(".toc-rail");
  if (rail && "IntersectionObserver" in window) {
    const byId = new Map([...rail.querySelectorAll("a")].map((a) => [decodeURIComponent(a.hash.slice(1)), a]));
    const headings = [...byId.keys()].map((id) => document.getElementById(id)).filter(Boolean);
    let current = null;
    const mark = (id) => {
      const link = byId.get(id);
      if (!link || link === current) return;
      current?.removeAttribute("aria-current");
      link.setAttribute("aria-current", "location");
      current = link;
    };
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).map((e) => e.target);
        if (visible.length > 0) mark(visible[0].id);
      },
      { rootMargin: "0px 0px -70% 0px" },
    );
    for (const heading of headings) observer.observe(heading);
  }
})();
