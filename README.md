# Redline

**Pre-flight review for database migrations.** A migration that runs in 40 ms against an
empty CI database can hold an `ACCESS EXCLUSIVE` lock for eleven minutes against a real
one. Redline reads the SQL, and says which statements block, which rewrite the table, and
which one can't be undone.

This repository is a landing page with a working product on it. The demo section isn't a
screenshot — it imports `rules.js` and runs it in the browser against whatever you type.

---

## What's here

```
index.html      the page
styles.css      one stylesheet, no framework, no build step
app.js          editor, findings panel, theme, one hidden thing
rules.js        the rule engine — the actual product
bin/redline.js  the same rules as a CLI, for CI
migrations/     two example migrations: the careless version and the careful one
```

No dependencies, no build. `index.html` is the deployed artifact.

## Run it

Any static server will do — ES modules need HTTP, so opening the file directly won't work.

```bash
python -m http.server 4321
```

Then open <http://localhost:4321>.

## Run it in CI

```bash
node bin/redline.js migrations/*.sql
```

Exits `1` if anything **blocking** is found, so the build stops. Cautions print and exit
`0` — a warning that breaks the build gets switched off within a week.

## The rule set

Twelve checks. Each one is a lock or durability hazard that PostgreSQL documents and that
a test database is too small to reveal.

| Rule | Severity | What it catches |
| --- | --- | --- |
| `drop-table` | blocking | The down-migration is a restore from backup |
| `drop-column` | blocking | Returns instantly, data is gone, `SELECT *` clients change shape |
| `truncate` | blocking | Not recoverable by rolling back; holds `ACCESS EXCLUSIVE` |
| `alter-type` | blocking | Full table rewrite under `ACCESS EXCLUSIVE` — reads stop too |
| `add-not-null-column` | blocking | Fails on any populated table; volatile `DEFAULT` rewrites it |
| `unbounded-write` | blocking | `UPDATE`/`DELETE` with no `WHERE` |
| `concurrent-in-transaction` | blocking | `CREATE INDEX CONCURRENTLY` inside `BEGIN` — Postgres refuses |
| `index-not-concurrent` | caution | Plain `CREATE INDEX` holds `SHARE`; every write queues |
| `set-not-null` | caution | Full table scan under `ACCESS EXCLUSIVE` |
| `fk-validated` | caution | Validating on creation locks both tables at once |
| `rename` | caution | Breaks the pods still running the old code |
| `no-lock-timeout` | caution | A waiting lock queues every query behind itself |

Two of these are graded by context rather than fired blindly:

- **`alter-type`** drops to *caution* when the target type is `varchar`/`text`, because
  widening a `varchar` is a catalog-only change on PG 9.2+ — but the engine can't see the
  *source* type, so the finding says which assumption it made.
- **`add-not-null-column`** reports *ok* for a constant `DEFAULT` on PG 11+, where the
  value is stored once in the catalog and nothing is rewritten.

## What it deliberately doesn't do

- **It pattern-matches SQL. It does not parse it.** Comments and string literals are
  handled so line numbers stay honest, but a sufficiently strange statement will slip past.
- **It never connects to a database**, so it can't know your row counts, your schema, or
  your server version. Where a verdict depends on one of those, the finding says so.
- **PostgreSQL only.** MySQL and MariaDB share some of these hazards and not others, and
  guessing across engines would make the output worse, not broader.
- **No fabricated proof.** No customer logos, no user counts, no testimonials. The page
  says what the tool does and then runs it in front of you.

## Licence

MIT.
