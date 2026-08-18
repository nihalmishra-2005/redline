/**
 * Redline — the rule engine.
 *
 * This file is the whole product. The page imports it and so does bin/redline.js,
 * so the browser demo and the CLI can never disagree about a verdict.
 *
 * Design note: this is a pattern matcher, not a SQL parser. It reads the text of a
 * migration and matches statement shapes that are known to be dangerous on
 * PostgreSQL. It never connects to a database, so it cannot know your table sizes
 * or your current schema. Every rule below is written to be honest about that
 * limit — where the answer genuinely depends on something we cannot see, the
 * finding says so instead of pretending to be sure.
 */

/** Lower number = louder. Used for sorting the findings panel. */
export const SEVERITY_RANK = { blocking: 0, caution: 1, clear: 2 };

/**
 * Defaults whose value is computed per row. On PostgreSQL 11+ a *constant* default
 * is stored once in the catalog and adding the column is instant; a volatile one
 * has to be evaluated for every existing row, which rewrites the table.
 */
const VOLATILE_DEFAULT =
  /\b(now|current_timestamp|clock_timestamp|statement_timestamp|random|gen_random_uuid|uuid_generate_v4|nextval)\b/i;

/**
 * Replace comment bodies with spaces rather than deleting them, so every character
 * index in the scrubbed text still lines up with the original. The line numbers in
 * the findings depend on that.
 */
function blankComments(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      while (i < sql.length && sql[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (two === '/*') {
      while (i < sql.length && sql.slice(i, i + 2) !== '*/') {
        out += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '  ';
      i += 2;
    } else if (sql[i] === "'" || sql[i] === '"') {
      // Keep string and identifier literals intact — a rule can legitimately match
      // inside a quoted identifier such as "order".
      const quote = sql[i];
      out += sql[i];
      i++;
      while (i < sql.length && sql[i] !== quote) {
        out += sql[i];
        i++;
      }
      if (i < sql.length) {
        out += sql[i];
        i++;
      }
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

/** Split on semicolons that are not inside a quoted or dollar-quoted literal. */
function splitStatements(sql) {
  const statements = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < sql.length && sql[i] !== quote) i++;
      i++;
    } else if (ch === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(i))) {
      const tag = sql.slice(i).match(/^\$[A-Za-z_]*\$/)[0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end === -1 ? sql.length : end + tag.length;
    } else if (ch === ';') {
      const text = sql.slice(start, i);
      if (text.trim()) statements.push({ text, index: start });
      start = i + 1;
      i++;
    } else {
      i++;
    }
  }
  const tail = sql.slice(start);
  if (tail.trim()) statements.push({ text: tail, index: start });
  return statements;
}

function lineOf(sql, index) {
  let line = 1;
  for (let i = 0; i < index && i < sql.length; i++) if (sql[i] === '\n') line++;
  return line;
}

/** Every match of `re`, with its absolute index in `text`. */
function matches(text, re, offset = 0) {
  const found = [];
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m;
  while ((m = rx.exec(text)) !== null) {
    found.push({ match: m, index: offset + m.index });
    if (m.index === rx.lastIndex) rx.lastIndex++;
  }
  return found;
}

/**
 * Each rule returns zero or more hits. `detail` says what the database actually
 * does; `fix` says what to write instead. Both are kept short enough to read in a
 * pull request without scrolling.
 */
const RULES = [
  {
    id: 'drop-table',
    severity: 'blocking',
    title: 'DROP TABLE has no rollback',
    find: (ctx) =>
      matches(ctx.sql, /\bDROP\s+TABLE\b/i).map((hit) => ({
        index: hit.index,
        detail:
          'The down-migration for this is a restore from backup. Anything still reading the table finds out at runtime.',
        fix: 'Stop writing to it, ship that, wait a release, then drop. Rename to <name>_deprecated first if you want a cheap undo.',
      })),
  },
  {
    id: 'drop-column',
    severity: 'blocking',
    title: 'DROP COLUMN is fast and permanent',
    // Scoped to the statement rather than a character window, so `DROP TABLE`
    // three lines below an unrelated `ALTER TABLE` is not misread as a column
    // drop. The lookahead keeps ALTER COLUMN ... DROP DEFAULT / DROP NOT NULL out.
    find: (ctx) =>
      ctx.statements
        .filter((st) => /\bALTER\s+TABLE\b/i.test(st.text))
        .flatMap((st) =>
          matches(
            st.text,
            /\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!TABLE\b|INDEX\b|CONSTRAINT\b|DEFAULT\b|NOT\b|IDENTITY\b|EXPRESSION\b)[\w"]+/i,
            st.index
          ).map((hit) => ({
            index: hit.index,
            detail:
              'Postgres only marks the column dead, so the statement returns immediately — but the data is gone, and any client doing SELECT * gets a different row shape from this moment on.',
            fix: 'Deploy the code that stops selecting the column first. Drop it in the release after that.',
          }))
        ),
  },
  {
    id: 'truncate',
    severity: 'blocking',
    title: 'TRUNCATE empties the table under an exclusive lock',
    find: (ctx) =>
      matches(ctx.sql, /\bTRUNCATE\b/i).map((hit) => ({
        index: hit.index,
        detail:
          'Not logged row by row, not recoverable by rolling the migration back, and it holds ACCESS EXCLUSIVE while it runs.',
        fix: 'If this is meant to clear test data, gate it so it cannot run against production.',
      })),
  },
  {
    id: 'alter-type',
    severity: 'blocking',
    title: 'Changing a column type rewrites the table',
    find: (ctx) =>
      matches(ctx.sql, /\bALTER\s+(?:COLUMN\s+)?[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\s+([\w ]+)/i).map((hit) => {
        const target = (hit.match[1] || '').trim().toLowerCase();
        // varchar(n) -> text, and varchar(n) -> varchar(m) where m > n, are
        // catalog-only changes on PG 9.2+. We cannot see the source type from
        // here, so the finding says which assumption it is resting on.
        const maybeCheap = /^(text|varchar|character varying)/.test(target);
        return {
          index: hit.index,
          severity: maybeCheap ? 'caution' : 'blocking',
          detail: maybeCheap
            ? 'Widening to ' +
              target +
              ' is a catalog-only change on PG 9.2+ — but only if the column is already varchar. From any other type it rewrites every row under ACCESS EXCLUSIVE, reads included.'
            : 'Every row is rewritten under an ACCESS EXCLUSIVE lock. Reads and writes both stop until it finishes, and on a large table that is not seconds.',
          fix: 'Add the new column, backfill in batches, move reads across, then drop the old one.',
        };
      }),
  },
  {
    id: 'add-not-null-column',
    severity: 'blocking',
    title: 'NOT NULL column added to a populated table',
    find: (ctx) =>
      ctx.statements.flatMap((st) => {
        const m = st.text.match(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?[\s\S]*?\bNOT\s+NULL\b/i);
        if (!m) return [];
        const defaultClause = st.text.match(/\bDEFAULT\s+([^,\n]+)/i);
        const index = st.index + m.index;
        if (!defaultClause) {
          return [
            {
              index,
              detail:
                'With no DEFAULT this fails the moment the table has a single row in it. It passes against an empty CI database and fails in production.',
              fix: 'Add the column nullable, backfill, then SET NOT NULL once the data is clean.',
            },
          ];
        }
        if (VOLATILE_DEFAULT.test(defaultClause[1])) {
          return [
            {
              index,
              detail:
                'DEFAULT ' +
                defaultClause[1].trim() +
                ' is evaluated per row, so Postgres rewrites the entire table instead of storing one value in the catalog.',
              fix: 'Add it nullable, backfill in batches, then set the default and the NOT NULL separately.',
            },
          ];
        }
        return [
          {
            index,
            severity: 'clear',
            detail: 'Constant default on PG 11+: stored once in the catalog, no table rewrite.',
            fix: '',
          },
        ];
      }),
  },
  {
    id: 'index-not-concurrent',
    severity: 'caution',
    title: 'Index build blocks writes',
    find: (ctx) =>
      matches(ctx.sql, /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)/i).map((hit) => ({
        index: hit.index,
        detail:
          'A plain CREATE INDEX holds a SHARE lock for the whole build. Reads keep working; every INSERT, UPDATE and DELETE queues behind it.',
        fix: 'CREATE INDEX CONCURRENTLY — slower, two passes, but it never blocks writers.',
      })),
  },
  {
    id: 'concurrent-in-transaction',
    severity: 'blocking',
    title: 'CONCURRENTLY cannot run inside a transaction',
    find: (ctx) =>
      ctx.inTransaction
        ? matches(ctx.sql, /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i).map((hit) => ({
            index: hit.index,
            detail:
              'This file opens a transaction, and Postgres refuses CREATE INDEX CONCURRENTLY inside one. Most migration tools wrap every file in a transaction by default, so this tends to fail only on the real run.',
            fix: 'Move it into its own migration and turn off the tool’s transaction wrapper for that file.',
          }))
        : [],
  },
  {
    id: 'set-not-null',
    severity: 'caution',
    title: 'SET NOT NULL scans the whole table',
    find: (ctx) =>
      matches(ctx.sql, /\bALTER\s+(?:COLUMN\s+)?[\w"]+\s+SET\s+NOT\s+NULL\b/i).map((hit) => ({
        index: hit.index,
        detail: 'Postgres verifies every existing row under ACCESS EXCLUSIVE before it will accept the constraint.',
        fix: 'On PG 12+, add a NOT VALID CHECK (col IS NOT NULL), validate that without the heavy lock, then SET NOT NULL — Postgres reuses the proof and skips the scan.',
      })),
  },
  {
    id: 'fk-validated',
    severity: 'caution',
    title: 'Foreign key validates against both tables',
    find: (ctx) =>
      ctx.statements.flatMap((st) => {
        const m = st.text.match(/ADD\s+CONSTRAINT\s+[\w"]+\s+FOREIGN\s+KEY/i);
        if (!m || /\bNOT\s+VALID\b/i.test(st.text)) return [];
        return [
          {
            index: st.index + m.index,
            detail:
              'Creating the constraint scans the referencing table and takes a lock on the referenced one at the same time. Two tables held at once is how a deploy turns into an incident.',
            fix: 'ADD CONSTRAINT ... NOT VALID now, then VALIDATE CONSTRAINT in a separate migration — that one only needs SHARE UPDATE EXCLUSIVE.',
          },
        ];
      }),
  },
  {
    id: 'rename',
    severity: 'caution',
    title: 'Rename breaks the code that is still running',
    find: (ctx) =>
      matches(ctx.sql, /\bRENAME\s+(?:COLUMN\s+)?[\w"]+\s+TO\b|\bRENAME\s+TO\b/i).map((hit) => ({
        index: hit.index,
        detail:
          'The rename itself is instant. The problem is the deploy window: for as long as the old pods are alive they are querying a name that no longer exists.',
        fix: 'Expand and contract. Add the new name, write to both, move reads across, drop the old one a release later.',
      })),
  },
  {
    id: 'unbounded-write',
    severity: 'blocking',
    title: 'UPDATE/DELETE with no WHERE clause',
    find: (ctx) =>
      ctx.statements.flatMap((st) => {
        const m = st.text.match(/^\s*(UPDATE|DELETE\s+FROM)\s+[\w".]+/i);
        if (!m || /\bWHERE\b/i.test(st.text)) return [];
        return [
          {
            index: st.index + st.text.indexOf(m[1]),
            detail:
              'Every row is touched in one transaction. The table bloats, the lock is held for the duration, and replicas fall behind while it drains.',
            fix: 'Batch it — loop over a bounded key range, commit each batch, and let autovacuum keep up.',
          },
        ];
      }),
  },
  {
    id: 'no-lock-timeout',
    severity: 'caution',
    title: 'No lock_timeout set',
    find: (ctx) => {
      if (ctx.hasLockTimeout) return [];
      const first = matches(ctx.sql, /\bALTER\s+TABLE\b|\bCREATE\s+(?:UNIQUE\s+)?INDEX\b|\bDROP\s+TABLE\b/i)[0];
      if (!first) return [];
      return [
        {
          index: first.index,
          detail:
            'A statement that needs ACCESS EXCLUSIVE waits behind any open transaction — and while it waits, it queues every other query behind itself. One long-running SELECT is enough to stall the table.',
          fix: "SET lock_timeout = '3s'; at the top of the file. Failing fast is recoverable; a queue behind a held lock is not.",
        },
      ];
    },
  },
];

/**
 * Review a migration.
 * @param {string} sql raw contents of a .sql migration file
 * @returns {{findings: Array, counts: {blocking:number, caution:number, clear:number}, statementCount: number}}
 */
export function review(sql) {
  const scrubbed = blankComments(sql || '');
  const statements = splitStatements(scrubbed);
  const ctx = {
    sql: scrubbed,
    statements,
    inTransaction: /\bBEGIN\b|\bSTART\s+TRANSACTION\b/i.test(scrubbed),
    hasLockTimeout: /\bSET\b[^;]*\block_timeout\b/i.test(scrubbed),
  };

  const findings = [];
  for (const rule of RULES) {
    for (const hit of rule.find(ctx) || []) {
      findings.push({
        id: rule.id,
        title: rule.title,
        severity: hit.severity || rule.severity,
        line: lineOf(ctx.sql, hit.index),
        index: hit.index,
        detail: hit.detail,
        fix: hit.fix,
      });
    }
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.line - b.line);

  const counts = { blocking: 0, caution: 0, clear: 0 };
  for (const f of findings) counts[f.severity]++;

  return { findings, counts, statementCount: statements.length };
}

/** Number of rules in the set — quoted on the page so the copy cannot drift. */
export const RULE_COUNT = RULES.length;
