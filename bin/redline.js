#!/usr/bin/env node
/**
 * Redline CLI — the same rules the page runs, in your pipeline.
 *
 *   node bin/redline.js migrations/*.sql
 *
 * Exits 1 if anything blocking is found, so it fails the build. Cautions are
 * printed and exit 0 — a warning that breaks CI gets switched off within a week.
 */

import { readFileSync } from 'node:fs';
import { review } from '../rules.js';

const files = process.argv.slice(2);

if (files.length === 0) {
  console.error('usage: redline <migration.sql> [...]');
  process.exit(2);
}

const LABEL = { blocking: 'BLOCKING', caution: 'caution ', clear: 'ok      ' };
let blocking = 0;

for (const file of files) {
  let sql;
  try {
    sql = readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`redline: cannot read ${file}: ${err.message}`);
    process.exit(2);
  }

  const { findings, counts } = review(sql);
  blocking += counts.blocking;

  console.log(`\n${file} — ${counts.blocking} blocking, ${counts.caution} caution`);
  for (const f of findings) {
    console.log(`  ${LABEL[f.severity]} ${file}:${f.line}  ${f.title}`);
    console.log(`             ${f.detail}`);
    if (f.fix) console.log(`             fix: ${f.fix}`);
  }
  if (findings.length === 0) console.log('  nothing to flag');
}

process.exit(blocking > 0 ? 1 : 0);
