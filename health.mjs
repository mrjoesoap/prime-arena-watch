// Prime Arena Watch - run log and email decisions
//
// Keeps health.json (saved on the claude/state branch, next to state/ but outside it, so it is never reported as a
// website change) and makes the "should Mark get an email about this?" decision for problems and monthly notes,
// so it is made the same way on every run instead of being left to judgement.
//
//   node health.mjs ok     after a scan that worked (scan.mjs exit 0 or 10)
//   node health.mjs fail   after a scan that still failed after the retries (exit 20); reads SCAN PROBLEMS from report.md
//   node health.mjs show   print the summary without recording anything
//
// The first line printed is "DECISION: ..." with zero or more of these words:
//   ALERT      (fail) this is the 2nd failed run in a row, or later - email Mark about the problem
//   QUIET      (fail) a single failed run - send nothing; the next good scan catches up on everything
//   RECOVERED  (ok)   a problem alert was sent earlier and scans work again - tell Mark
//   HEARTBEAT  (ok)   first good scan of a new month - send the short monthly "still running" note
//   NONE       nothing to send on account of health
// The lines after it are a plain-English summary to quote word for word in emails.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const FILE = process.env.HEALTH_FILE || path.join(ROOT, 'health.json');
const REPORT = process.env.HEALTH_REPORT || path.join(ROOT, 'report.md');
const NOW = process.env.HEALTH_NOW ? new Date(process.env.HEALTH_NOW) : new Date(); // override for tests
const ALERT_AFTER = 2; // failed runs in a row before Mark hears about it (daily runs: about two days)
const KEEP_RUNS = 120;

const TZ = 'Europe/Dublin';
const when = (d) => { // e.g. "Thu 10 Dec, 19:14" in Dublin time
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
};
const monthOf = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}`;
};

function load() {
  if (!existsSync(FILE)) return { lastSuccess: null, failStreak: 0, streakStarted: null, alerted: false, lastHeartbeatMonth: null, runs: [] };
  return JSON.parse(readFileSync(FILE, 'utf8'));
}

function save(h) {
  h.runs = h.runs.slice(-KEEP_RUNS);
  writeFileSync(FILE, JSON.stringify(h, null, 2) + '\n');
}

function problemsFromReport() {
  try {
    const text = readFileSync(REPORT, 'utf8');
    const lines = text.split('\n').filter((l) => l.startsWith('- '));
    return lines.map((l) => l.slice(2).trim()).join(' | ').slice(0, 300) || 'unknown problem';
  } catch {
    return 'report.md not found';
  }
}

function summary(h) {
  const out = [];
  out.push(`Last successful scan: ${h.lastSuccess ? when(h.lastSuccess) : 'none recorded yet'}`);
  if (h.failStreak > 0) out.push(`Failed runs in a row: ${h.failStreak} (since ${when(h.streakStarted)})`);
  const since = NOW.getTime() - 30 * 24 * 3600 * 1000;
  const recent = h.runs.filter((r) => new Date(r.at).getTime() >= since);
  const ok = recent.filter((r) => r.ok).length;
  out.push(`Last 30 days: ${ok} of ${recent.length} scheduled scans worked, ${recent.length - ok} blocked or failed`);
  return out;
}

const cmd = process.argv[2];
const h = load();
const decision = [];

if (cmd === 'ok') {
  if (h.alerted) decision.push('RECOVERED');
  h.lastSuccess = NOW.toISOString();
  h.failStreak = 0;
  h.streakStarted = null;
  h.alerted = false;
  if (h.lastHeartbeatMonth !== monthOf(NOW)) {
    decision.push('HEARTBEAT');
    h.lastHeartbeatMonth = monthOf(NOW);
  }
  h.runs.push({ at: NOW.toISOString(), ok: true });
  save(h);
} else if (cmd === 'fail') {
  h.failStreak += 1;
  if (!h.streakStarted) h.streakStarted = NOW.toISOString();
  h.runs.push({ at: NOW.toISOString(), ok: false, problem: problemsFromReport() });
  if (h.failStreak >= ALERT_AFTER) {
    decision.push('ALERT');
    h.alerted = true;
  } else {
    decision.push('QUIET');
  }
  save(h);
} else if (cmd !== 'show') {
  console.error('usage: node health.mjs ok | fail | show');
  process.exit(2);
}

console.log(`DECISION: ${decision.join(' ') || 'NONE'}`);
for (const l of summary(h)) console.log(l);
