// Offline tests for the scanner's text extraction, keyword hints and the run log. No network needed.
//   node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitPage, bodyToText, keywordHits } from '../scan.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Markup copied from the live contact page (10 Dec 2026), trimmed. The decoy's label and its position change per load.
const decoy = (label) => `\t\t<div id="wpforms-1941-field_5-container"
\t\t\tclass="wpforms-field wpforms-field-text"
\t\t\tdata-field-type="text"
\t\t\tdata-field-id="5"
\t\t\t>
\t\t\t<label class="wpforms-field-label" for="wpforms-1941-field_5" >${label}</label>
\t\t\t<input type="text" id="wpforms-1941-field_5" class="wpforms-field-medium" name="wpforms[fields][5]" >
\t\t</div>
`;
const hideScript = `<script>
\t\t\t\t( function() {
\t\t\t\t\tconst style = document.createElement( 'style' );
\t\t\t\t\tstyle.appendChild( document.createTextNode( '#wpforms-1941-field_5-container { position: absolute !important; overflow: hidden !important; display: inline !important; height: 1px !important; width: 1px !important; z-index: -1000 !important; padding: 0 !important; } #wpforms-1941-field_5-container input { visibility: hidden; }' ) );
\t\t\t\t\tdocument.head.appendChild( style );
\t\t\t\t\tdocument.currentScript?.remove();
\t\t\t\t} )();
\t\t\t</script>`;
const nameField = `<div id="wpforms-1941-field_1-container" class="wpforms-field wpforms-field-name" data-field-type="name" data-field-id="1"><fieldset><legend class="wpforms-field-label">Name <span class="wpforms-required-label">*</span></legend><div><label for="wpforms-1941-field_1" class="wpforms-field-sublabel after">First</label></div><div><label for="wpforms-1941-field_1-last" class="wpforms-field-sublabel after">Last</label></div></fieldset></div>`;
const emailField = `<div id="wpforms-1941-field_2-container" class="wpforms-field wpforms-field-email" data-field-type="email" data-field-id="2"><label class="wpforms-field-label" for="wpforms-1941-field_2">Email <span class="wpforms-required-label" aria-hidden="true">*</span></label><input type="email" id="wpforms-1941-field_2"></div>`;
const messageField = `<div id="wpforms-1941-field_3-container" class="wpforms-field wpforms-field-textarea" data-field-type="textarea" data-field-id="3"><label class="wpforms-field-label" for="wpforms-1941-field_3">Message</label><textarea id="wpforms-1941-field_3"></textarea></div>`;
const companyField = `<div id="wpforms-1941-field_4-container" class="wpforms-field wpforms-field-text" data-field-type="text" data-field-id="4"><label class="wpforms-field-label" for="wpforms-1941-field_4">Company <span class="wpforms-required-label">*</span></label><input type="text" id="wpforms-1941-field_4"></div>`;

const page = (fields) => `<!DOCTYPE html><html><head><title>Contact Us | Prime Arena Dublin</title></head><body>
<header><nav><a href="/">Home</a></nav></header>
<main><h1>Contact us</h1><form id="wpforms-form-1941" class="wpforms-validate wpforms-form wpforms-ajax-form">
<noscript>Please enable JavaScript in your browser to complete this form.</noscript>
<div class="wpforms-field-container">${fields}${hideScript}</div><button>Submit</button></form></main>
<footer>© Prime Arena</footer></body></html>`;

const textOf = (html) => bodyToText(splitPage(html).body).text;

test('form decoy is ignored wherever it lands and whatever its label', () => {
  const loadA = page(nameField + decoy('Email Name Message') + emailField + messageField + companyField);
  const loadB = page(nameField + emailField + messageField + decoy('Message Name Email') + companyField);
  assert.equal(textOf(loadA), textOf(loadB));
  assert.doesNotMatch(textOf(loadA), /Email Name Message|Message Name Email/);
});

test('real form fields are kept, including other plain text fields', () => {
  const t = textOf(page(nameField + decoy('is all all') + emailField + messageField + companyField));
  for (const label of ['Name *', 'First', 'Last', 'Email *', 'Message', 'Company *', 'Submit']) assert.ok(t.split('\n').includes(label), `missing "${label}"`);
});

test('pages without the hiding script are left alone', () => {
  const t = textOf(page(nameField + decoy('Email Name Message') + emailField).replace(hideScript, ''));
  assert.match(t, /Email Name Message/);
});

test('keyword hints match whole words only', () => {
  const hits = (s) => keywordHits(s.split('\n').map((l) => '+' + l).join('\n'));
  assert.deepEqual(hits('See more updates\nPrime Arena at the Stadium Business summit\nSeason Zero'), []);
  assert.deepEqual(hits('Season tickets go on sale in March').sort(), ['on sale', 'season tickets', 'tickets'].sort());
  assert.deepEqual(hits('Planning permission granted by An Coimisiún Pleanála').sort(), ['an coimisiún pleanála', 'planning permission'].sort());
  assert.deepEqual(hits('- Welcome our new head coach'), ['head coach', 'coach']);
  assert.deepEqual(keywordHits('--- a/state/pages/x.txt\n+++ b/state/pages/x.txt\n-old line\n+tickets'), ['tickets']);
});

test('run log: one failure is quiet, two alert, recovery and monthly note are flagged once', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paw-'));
  const env = { ...process.env, HEALTH_FILE: path.join(dir, 'health.json'), HEALTH_REPORT: path.join(dir, 'report.md') };
  writeFileSync(env.HEALTH_REPORT, '# scan\n\n## SCAN PROBLEMS (1)\n- https://www.primearenaholdings.com/sitemap_index.xml: captcha - BOT-CHALLENGE\n');
  const run = (cmd, now) => execFileSync('node', [path.join(ROOT, 'health.mjs'), cmd], { env: { ...env, HEALTH_NOW: now }, encoding: 'utf8' }).split('\n')[0];

  assert.equal(run('ok', '2026-12-11T20:05:00Z'), 'DECISION: HEARTBEAT'); // first good scan of the month
  assert.equal(run('ok', '2026-12-12T20:05:00Z'), 'DECISION: NONE');
  assert.equal(run('fail', '2026-12-13T20:30:00Z'), 'DECISION: QUIET');
  assert.equal(run('ok', '2026-12-14T20:05:00Z'), 'DECISION: NONE'); // single blip: never mentioned
  assert.equal(run('fail', '2026-12-15T20:30:00Z'), 'DECISION: QUIET');
  assert.equal(run('fail', '2026-12-16T20:30:00Z'), 'DECISION: ALERT');
  assert.equal(run('fail', '2026-12-17T20:30:00Z'), 'DECISION: ALERT');
  assert.equal(run('ok', '2026-12-18T20:05:00Z'), 'DECISION: RECOVERED');
  assert.equal(run('ok', '2026-12-19T20:05:00Z'), 'DECISION: NONE');
  assert.equal(run('ok', '2027-01-01T20:05:00Z'), 'DECISION: HEARTBEAT');

  const h = JSON.parse(readFileSync(env.HEALTH_FILE, 'utf8'));
  assert.equal(h.runs.length, 10);
  assert.match(h.runs[2].problem, /BOT-CHALLENGE/);
  const show = execFileSync('node', [path.join(ROOT, 'health.mjs'), 'show'], { env: { ...env, HEALTH_NOW: '2027-01-01T21:00:00Z' }, encoding: 'utf8' });
  assert.match(show, /Last successful scan: Fri 1 Jan, 20:05/);
  assert.match(show, /Last 30 days: 6 of 10 scheduled scans worked, 4 blocked or failed/);
});
