# DECISIONS

Track: **Part 2 — the premium home page.** Product: *Redline*, a pre-flight review for
database migrations. The product is invented; the tool on the page is real and runs in your
browser. *(Question 1 is phrased for the scraper track — I've answered its equivalent here.)*

## 1. Why this approach over the obvious alternative I rejected

The brief accepts a screenshot or a mock dashboard card for "show the product". The obvious
build is a beautiful fake: mocked-up findings, static markup, nothing behind it. I rejected
it because a mock has to be *believed*, and the same brief says honesty is the biggest
grading axis. So the demo section **is** the product — `rules.js` is imported by the page
and by `bin/redline.js`, and the panel updates as you type. Nothing is staged.

That decided the stack: static HTML, CSS and two ES modules. No framework, no build step. A
React app would have bought a toolchain to ship one interactive panel, and the thing I
needed — a rule engine that runs identically in a browser and in Node — is plain JavaScript
either way. The deployed artifact is the source.

Two smaller ones. **Motion:** exactly one animation exists — findings staggering in when the
verdict changes — because that motion shows the engine working. No scroll reveals, no hover
transforms. **Dark mode:** tokens are declared three times on purpose (base,
`prefers-color-scheme`, `[data-theme]`) and the saved theme is applied by an inline script in
`<head>`, so there's no light flash before a dark page.

The one pattern I refused outright is the social-proof strip. A new product has no logos and
no user count, and inventing either is the fastest way to lose an engineer. That slot says
*"No logo wall"* and states what the tool actually is instead.

## 2. One trade-off, and what I'd do with a real week

Redline pattern-matches SQL; it doesn't parse it. Regexes over comment-scrubbed text got
twelve useful rules working in an afternoon, and they stay readable enough to audit. The cost
is real: an odd statement slips past, and the engine can't see the source type in
`ALTER COLUMN ... TYPE`, so that rule reports the assumption it made rather than a certainty.

With a week: swap the matcher for libpg_query — Postgres' own parser — and work on the parse
tree; then read `information_schema` so it can say *"this table has 40M rows, that lock holds
for minutes"* instead of *"this takes a lock"*. Then the GitHub app, which is the third card
in "Where it runs" and is labelled as not built.

## 3. Where I used AI, and what I verified afterwards

Heavily — copy drafts, the stylesheet, and the first pass at the rule engine. Three things I
checked rather than accepted:

- **The Postgres claims**, against the docs, because a linter that is confidently wrong is
  worse than none. Corrections: `CREATE INDEX` takes `SHARE` and blocks writes, not reads;
  `ADD COLUMN ... NOT NULL DEFAULT <constant>` stopped rewriting the table in **PG 11**, so a
  constant default now reports *ok* and only a volatile one is flagged; `SET NOT NULL` can
  skip its scan on **PG 12+** via a validated `CHECK`, so the fix text says that.
- **A real bug in `drop-column`** — it matched `DROP TABLE` as a column drop whenever an
  unrelated `ALTER TABLE` sat within 200 characters. Now scoped to the enclosing statement,
  with a lookahead that excludes `DROP DEFAULT` and `DROP NOT NULL`.
- **The layout, measured not eyeballed:** no element crosses the viewport at 390 px, and both
  palettes were checked on every surface — nav, panes, cards, footer, chips — not just `body`.
