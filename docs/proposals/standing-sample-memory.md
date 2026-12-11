# Speicher der Stichprobe `approval standing-discard sample` (A-9955)

Status: Weg A gebaut, siehe D496 in [abweichungen.md](../abweichungen.md) · Stand v0.4.0 (52e49dec) · Plan: P-2270

**Ergebnis der Messung (2700 offene Vorschläge, 14 Seiten):** In einem Aufruf stieg die RSS von 289 auf 1423 MB, bei einer Seite je Aufruf blieb sie bei 457 bis 461 MB. Der Heap blieb in beiden Fällen flach. Die Ursache ist nativer Speicher je Seite, den der Prozess erst beim nächsten Durchlauf der Ereignisschleife zurückgibt. `temp_store = FILE` und `PRAGMA shrink_memory` änderten nichts. Nachmessen mit `pnpm eval:standing-sample` (`eval/standing-sample/`, mit `--no-yield` als Gegenprobe).

## 1. Wo der Speicher wächst (Code; die Gewichtung entscheidet erst der Messtest)

- **Nicht in der Stichprobe.** Das Reservoir hält höchstens `limit` ≤ 100 Einträge (`src/main.ts:262-266`, `SAMPLE_MAX` in `src/trust/standing-discard.ts:88`), `matched` und `examined` sind Zähler. Wenn das Reservoir nur IDs hält, spart das höchstens 100 Aussagen.
- **Spitze je Seite, danach Müll.** Jede Seite legt eine eigene `DuplicatePage` an (`src/decision/policy/approval-rerun.ts:98`) und liest damit beim ersten Duplikat-Urteil jede bestätigte und offene Aussage des Bereichs mit `c.*` (`src/decision/policy/duplicate-original.ts:194-199`, `:284`), dazu bis zu 400 Klassifikationen (`:49`, `:85`). Bei 2700 offenen Vorschlägen sind das 14 volle Lesungen des Bereichs, wobei die Spitze aus einer einzigen kommt.
- **Wachstum über alle Seiten.** Die Begriffe geschriebener Texte (`pendingWords`, `pendingStems`, `src/search/lexical/index.ts:170-171`) werden nur außerhalb einer Transaktion geleert (`:304-307`). Jeder Trockenlauf liegt ganz in einer Transaktion (`approval-rerun.ts:56`). Jede zurückgerollte Übernahme schreibt über `reindexRule` (`src/decision/policy/adopt.ts:50`, `src/db/fts.ts:100-124`) weitere Begriffe hinein, und jede Suche liest danach alle wartenden Begriffe neu (`src/search/lexical/vocabulary.ts:80-103`). Die Menge ist durch den Wortschatz begrenzt, die Zeit je Suche wächst aber mit. Das passt zu 4 min statt der gemessenen 10–12 s je 5000 (`src/approval/discard-routes.ts:323`). Jede Übernahme verwirft außerdem die Vektormatrix (`fts.ts:110`, `src/search/semantic/vector-store.ts:85`).
- **Außerhalb des V8-Heaps.** Je Zeile und je Messung entstehen Sicherungspunkte (`approval-rerun.ts:123`, `src/decision/policy/duplicate-measure.ts:58`), und wegen `temp_store = MEMORY` (`src/db/connection.ts:12`) liegen ihre Teiljournale im RAM. Exit 137 ist ein SIGKILL des cgroups, kein V8-Heap-Limit (das endet mit 134). Die RSS lag also über 3072m. Ob Heap oder nativer Speicher die Ursache ist, zeigt erst die Messung.
- **Dieselbe Schleife zählt auch die Freigabeseite** (`standingDryRun`, `src/main.ts:281-296`). Sie hat dasselbe Risiko auf demselben Bereich.

## 2. Wege

- **A: begrenzter Aufruf mit Fortsetzung (empfohlen).** Der Server liest je Aufruf höchstens eine Seite (200) und antwortet mit `next_after`. Die CLI ruft weiter, bis `next_after` null ist oder `examined ≥ DISCARD_COUNT_MAX`. Die Ziehung ist Bottom-k: Der Schlüssel sind 32 Bit aus sha256(seed ‖ rule_id). Jede Seite liefert ihre `limit` kleinsten Treffer mit Inhalt, die CLI mischt sie. Der Server bleibt zustandslos und nur lesend und gibt nie Daten des Clients zurück. Die Ziehung hängt nicht von Seitengrenzen ab.
  Vorteil: Transaktion, Seite und Blockade der Ereignisschleife enden je Aufruf, und zwar unabhängig vom Bestand. Nachteil: Die Route antwortet seitenweise, das bricht den Ops-Vertrag (die CLI-Ausgabe bleibt gleich). Gleicher Seed ergibt eine andere Ziehung als v0.4.0. Zwischen den Aufrufen kann sich der Bestand ändern.
- **A2 (Variante):** Der Fortsetzungsstand ist der mulberry32-Zustand (`main.ts:231-240`) mit `matched` und höchstens 100 Reservoir-IDs, die Inhalte lädt der letzte Aufruf. Die Ziehung bleibt wie in v0.4.0. Dafür nimmt der Server IDs vom Client an, und die Klassifikation der Gezogenen muss am Ende neu laufen.
- **B: ein Aufruf, Ursachen behoben.** Der Index wird einmal je Trockenlauf-Aufruf statt je Seite gelesen und ohne `c.*`. Die wartenden Begriffe werden nach jedem Zurückrollen außerhalb der Transaktion nachgelesen. Vorteil: kein Vertragswechsel, der Seed bleibt gleich, die Freigabeseite profitiert mit. Nachteil: Die Spitze wächst weiter mit dem Bereich, der Aufruf blockiert die Ereignisschleife weiter minutenlang, und jede Ursache muss einzeln gemessen sein.
- **Verworfen:** Ein Reservoir nur aus IDs hat ohne Seitenschnitt keine Wirkung (siehe 1.). Die Annahme, die Ereignisschleife zwischen den Seiten freizugeben helfe nicht, hat die Messung widerlegt: Ohne Durchlauf wächst die RSS über 14 Seiten von 302 auf 1622 MB, mit Durchlauf bleibt sie bei 457 bis 461 MB. Als alleiniger Weg innerhalb eines Aufrufs ist es trotzdem verworfen, Gründe in D496.
- **Empfehlung:** zuerst den Messtest auf v0.4.0, dann A. Der Fix für die wartenden Begriffe aus B läuft getrennt, weil er auch Suche und Freigabeseite betrifft. Zeigt der Test kein Wachstum über Seiten, sondern nur die Spitze je Seite, wird nur die Index-Lesung schmaler.

## 3. Messtest

- Der Bereich ist erfunden und erzeugt: 2700 offene Vorschläge mit einem Anteil Duplikate und `volume`, bestätigte Aussagen und Einstellungen, unter denen ein Teil im Trockenlauf übernommen würde. Sonst bleibt der Begriffspfad kalt.
- Der Test läuft im Kindprozess `node --expose-gc --max-old-space-size=<Grenze>` (`spawn(process.execPath)`). Ein Heap-Abbruch ist dann rot, ohne Vitest mitzureißen.
- Messpunkt ist der einspritzbare `run` von `standingSample` (`main.ts:250`). Er hüllt `rerunApproval` ein, ruft nach jeder Seite `gc()` auf und notiert `heapUsed`, `external`, `arrayBuffers` und `rss`.
- Robust messbar sind Verhältnisse im selben Prozess: (i) Steigung des behaltenen Heaps nach `gc()` von Seite 2 bis zur letzten Seite nahe 0, (ii) Spitze je Aufruf bei 900 und 2700 offenen Vorschlägen im Verhältnis ≤ 1,3, (iii) `rss − heapTotal` getrennt, damit native Ursachen sichtbar werden.
- Nicht robust sind absolute MB, die Laufzeit und Heap-Snapshots. Snapshots dienen nur zur Zuordnung von Hand (`v8.writeHeapSnapshot` nach Seite 1 und 14). Bleibt (i) bis (iii) auf v0.4.0 grün, bildet der Generator die Produktion nicht ab. Dann kommen Zählungen und Textlängen des Bereichs als Parameter hinzu, keine Inhalte.

## 4. Was gleich bleibt

- Der Seed wird ohne Angabe gezogen und genannt. Gleicher Seed und gleicher Bestand ergeben dieselbe Ziehung, gleichmäßig über das Gelesene.
- Die Ausgabe ist `StandingSampleAnswer` (strict, `standing-discard.ts:110-112`).
- `examined` ist die Summe der gelesenen Vorschläge. `matched` ist die Grundgesamtheit nach `unattestedHits` (`approval-rerun.ts:276`). `capped` ist wahr, wenn bei `examined ≥ DISCARD_COUNT_MAX` noch Ungelesenes bleibt.
- Die Route `POST /ops/approval/:scope/standing-discard/sample` bleibt auf dem Ops-Kanal mit Bearer (`src/ops/cli-routes.ts:64`) und nur lesend.
