/**
 * Redline — page behaviour.
 *
 * Three jobs: run the rule engine against the editor, keep the theme honest,
 * and hide one thing for whoever goes looking.
 */

import { review, RULE_COUNT } from './rules.js';

/* ── Sample migrations ──────────────────────────────────────────────
   Written the way these actually turn up in a pull request: a comment
   explaining the ticket, and a statement that is fine on the CI database.
   The last one is the same change as the first, written carefully — the
   panel going quiet is the point of it. */

const SAMPLES = {
  column: {
    file: '0043_add_billing_email.sql',
    sql: `-- 0043_add_billing_email.sql
-- Billing wants a contact address separate from the login email.

ALTER TABLE customers
  ADD COLUMN billing_email varchar(255) NOT NULL;

CREATE UNIQUE INDEX idx_customers_billing_email
  ON customers (billing_email);

ALTER TABLE invoices
  ADD CONSTRAINT fk_invoices_customer
  FOREIGN KEY (customer_id) REFERENCES customers (id);
`,
  },
  index: {
    file: '0044_index_orders_status.sql',
    sql: `-- 0044_index_orders_status.sql
-- The orders dashboard is doing a sequential scan on status.

BEGIN;

SET lock_timeout = '3s';

CREATE INDEX CONCURRENTLY idx_orders_status
  ON orders (status, created_at DESC);

ALTER TABLE orders
  ALTER COLUMN status TYPE varchar(32);

COMMIT;
`,
  },
  cleanup: {
    file: '0045_retire_legacy_billing.sql',
    sql: `-- 0045_retire_legacy_billing.sql
-- Legacy billing columns are unused since we moved to Stripe.

ALTER TABLE customers
  DROP COLUMN legacy_billing_ref;

UPDATE customers
  SET billing_provider = 'stripe';

DROP TABLE legacy_invoices;
`,
  },
  safe: {
    file: '0046_add_billing_email.sql',
    sql: `-- 0046_add_billing_email.sql
-- Same change as 0043, written so it can run at 3pm on a Tuesday.

SET lock_timeout = '3s';

ALTER TABLE customers
  ADD COLUMN billing_email varchar(255);

CREATE UNIQUE INDEX CONCURRENTLY idx_customers_billing_email
  ON customers (billing_email);

-- Validated separately in 0047, where a long scan can't hold up a deploy.
ALTER TABLE invoices
  ADD CONSTRAINT fk_invoices_customer
  FOREIGN KEY (customer_id) REFERENCES customers (id)
  NOT VALID;
`,
  },
};

/* ── Elements ───────────────────────────────────────────────────────── */

const editor = document.getElementById('sql');
const gutter = document.querySelector('[data-gutter]');
const findingsList = document.querySelector('[data-findings]');
const verdict = document.querySelector('[data-verdict]');
const verdictText = document.querySelector('[data-verdict-text]');
const fileName = document.querySelector('[data-file-name]');
const statementCount = document.querySelector('[data-statement-count]');
const sampleButtons = Array.from(document.querySelectorAll('[data-sample]'));
const toast = document.querySelector('[data-toast]');

/* ── Rule count, injected so the copy can never drift from the code ─── */

const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen', 'twenty',
];

for (const node of document.querySelectorAll('[data-rule-count]')) {
  node.textContent = NUMBER_WORDS[RULE_COUNT] || String(RULE_COUNT);
}

/* ── Editor ─────────────────────────────────────────────────────────── */

/** Line numbers, with the flagged ones picked out in the accent colour. */
function paintGutter(lineTotal, flaggedLines) {
  const rows = [];
  for (let n = 1; n <= lineTotal; n++) {
    rows.push(flaggedLines.has(n) ? `<span data-flagged>${n}</span>` : `<span>${n}</span>`);
  }
  gutter.innerHTML = rows.join('');
  gutter.scrollTop = editor.scrollTop;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

/** Put the caret on a line and scroll it into view. */
function jumpToLine(line) {
  const lines = editor.value.split('\n');
  let start = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) start += lines[i].length + 1;
  const end = start + (lines[line - 1] ? lines[line - 1].length : 0);

  editor.focus();
  editor.setSelectionRange(start, end);

  // setSelectionRange doesn't scroll on its own in every browser. Line height
  // is read from the computed style so this survives a change to the type scale.
  const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 20;
  const target = (line - 1) * lineHeight - editor.clientHeight / 2 + lineHeight;
  editor.scrollTop = Math.max(0, target);
  gutter.scrollTop = editor.scrollTop;
}

/* ── Findings ───────────────────────────────────────────────────────── */

const SEVERITY_LABEL = { blocking: 'blocking', caution: 'caution', clear: 'ok' };

/** The one hidden thing on this page. Sticks around once found. */
const EGG_FINDING = {
  id: 'rule-zero',
  severity: 'clear',
  line: 1,
  title: "Rule 0 — the one we don't ship",
  detail:
    'DROP DATABASE production; — Redline has no advice here. Restore from the backup you tested in March. You did test it in March.',
  fix: 'There is no fix. That was the whole joke.',
};

let eggFound = false;
let lastSignature = null;

function renderFindings(findings) {
  // Re-rendering on every keystroke would restart the stagger animation and
  // make the panel strobe. Only redraw when the set of findings actually moves.
  const signature = findings.map((f) => `${f.id}:${f.line}`).join('|');
  if (signature === lastSignature) return;
  lastSignature = signature;

  if (findings.length === 0) {
    findingsList.innerHTML =
      '<li class="findings__empty">Nothing to flag. Every statement here either takes a lock Postgres can share, or can be undone without a backup.</li>';
    return;
  }

  findingsList.innerHTML = findings
    .map(
      (f, i) => `
      <li class="finding" style="--i:${i}" data-line="${f.line}" tabindex="0" role="button">
        <div class="finding__head">
          <span class="finding__sev" data-sev="${f.severity}">${SEVERITY_LABEL[f.severity]}</span>
          <span class="finding__line">line ${f.line}</span>
        </div>
        <p class="finding__title">${escapeHtml(f.title)}</p>
        <p class="finding__detail">${escapeHtml(f.detail)}</p>
        ${f.fix ? `<p class="finding__fix"><strong>Instead:</strong> ${escapeHtml(f.fix)}</p>` : ''}
      </li>`
    )
    .join('');
}

function renderVerdict({ blocking, caution }) {
  let state = 'clear';
  let text = 'Nothing to flag — safe to merge.';

  if (blocking > 0) {
    state = 'blocking';
    text = `${blocking} blocking, ${caution} caution — Redline would fail this build.`;
  } else if (caution > 0) {
    state = 'caution';
    text = `${caution} caution — it will run, but read them before you schedule it.`;
  }

  verdict.setAttribute('data-state', state);
  verdictText.textContent = text;
}

function run() {
  const sql = editor.value;
  const result = review(sql);
  const findings = eggFound ? [...result.findings, EGG_FINDING] : result.findings;

  paintGutter(sql.split('\n').length, new Set(findings.map((f) => f.line)));
  renderFindings(findings);
  renderVerdict(result.counts);
  statementCount.textContent = String(result.statementCount);
}

/* ── Wiring ─────────────────────────────────────────────────────────── */

let debounce;
editor.addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(run, 140);
});

editor.addEventListener('scroll', () => {
  gutter.scrollTop = editor.scrollTop;
});

findingsList.addEventListener('click', (event) => {
  const card = event.target.closest('.finding');
  if (card) jumpToLine(Number(card.dataset.line));
});

findingsList.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('.finding');
  if (!card) return;
  event.preventDefault();
  jumpToLine(Number(card.dataset.line));
});

function loadSample(key) {
  const sample = SAMPLES[key];
  if (!sample) return;
  editor.value = sample.sql;
  fileName.textContent = sample.file;
  editor.scrollTop = 0;
  lastSignature = null; // force the stagger — switching samples is worth the motion
  run();
}

for (const button of sampleButtons) {
  button.addEventListener('click', () => {
    for (const other of sampleButtons) other.setAttribute('aria-pressed', String(other === button));
    loadSample(button.dataset.sample);
  });
}

/* ── Theme ──────────────────────────────────────────────────────────── */

const root = document.documentElement;
const themeToggle = document.querySelector('[data-theme-toggle]');

function currentTheme() {
  const explicit = root.getAttribute('data-theme');
  if (explicit) return explicit;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncToggleLabel() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  themeToggle.setAttribute('aria-label', `Switch to ${next} theme`);
}

themeToggle.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  try {
    localStorage.setItem('redline-theme', next);
  } catch (e) {
    /* private mode — the toggle still works for this page view */
  }
  syncToggleLabel();
});

// Someone who never touched the toggle should follow the OS if it changes.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncToggleLabel);
syncToggleLabel();

/* ── One hidden thing ───────────────────────────────────────────────── */

const KONAMI = [
  'ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight',
  'b', 'a',
];
let progress = 0;

let toastTimer;
function showToast(message) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4000);
}

window.addEventListener('keydown', (event) => {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  progress = key === KONAMI[progress] ? progress + 1 : key === KONAMI[0] ? 1 : 0;
  if (progress < KONAMI.length) return;

  progress = 0;
  if (eggFound) return;
  eggFound = true;
  lastSignature = null;
  run();
  showToast('Rule 0 unlocked. Check the bottom of the panel.');
});

/* ── Go ─────────────────────────────────────────────────────────────── */

loadSample('column');
