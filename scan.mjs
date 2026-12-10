// Prime Arena Watch - scanner
//
// What it does:
//   1. Reads the Prime Arena sitemaps to find every public page and blog post.
//   2. Downloads each page and boils it down to plain text (words, links, image/file names).
//   3. Saves that text into ./state/ (one small text file per page).
//   4. Uses git to compare against the previous scan, and writes report.md describing
//      everything that is new, changed or removed.
//
// It does NOT commit or email anything - the scheduled agent does that after reading report.md.
//
// Exit codes:  0 = nothing changed (or first-ever baseline)   10 = changes found   20 = scan problems only
//
// No dependencies - plain Node 18+.

import { readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = 'https://www.primearenaholdings.com';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(ROOT, 'state');
const PAGES = path.join(STATE, 'pages');
const UA = 'PrimeArenaWatch/1.0 (personal change monitor; runs once a day)';
const DELAY_MS = 700; // be polite: under 2 requests per second
const MAX_DIFF_CHARS = 7000; // per file, keeps the report readable

// Words and phrases that hint a change may be big news. Matched as whole words against the added/removed text
// (so "date" no longer matches "update"). Words that appear on nearly every page of this site - arena, season,
// venue, cherrywood, league, partner - are deliberately left out: they flagged everything as important.
// These are only hints for the agent; INSTRUCTIONS.md decides what actually gets [IMPORTANT].
const KEYWORDS = [
  'tickets?', 'season tickets?', 'on sale', 'box office', 'prices?', 'membership', 'merch(?:andise)?', 'jersey',
  'planning (?:permission|application|decision|approval|granted|refused)', 'an (?:bord|coimisi[uú]n) plean[aá]la',
  'appeal', 'objections?', 'construction', 'break(?:s|ing)? ground', 'groundbreaking', 'sod[- ]turning', 'contractor',
  'opening (?:date|night|season)', 'open(?:s|ing)? in 20\\d\\d',
  'sign(?:s|ed|ing|ings)', 'roster', 'head coach', 'coach(?:es)?', 'general manager', 'franchise', 'team name', 'crest',
  'sponsors?', 'sponsorship', 'naming rights', 'investors?', 'investment', 'funding', 'grants?',
  'cancel(?:s|led|lation)?', 'postpone(?:s|d|ment)?', 'delay(?:s|ed)?', 'approved', 'refused', 'rejected',
  'jobs?', 'careers?', 'hiring', 'vacanc(?:y|ies)', 'tender', 'capacity',
];
const KEYWORD_RES = KEYWORDS.map((k) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${k})(?![\\p{L}\\p{N}])`, 'giu'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

// ---------- fetching ----------

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    let blocked = false;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache', Accept: 'text/html,application/xml,application/json,*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.text();
      // The site's host (SiteGround) sometimes answers automated visitors with a captcha page instead of the real page.
      // We never try to solve or sneak past it - we just wait politely and try again later.
      if (res.status === 429 || /sgcaptcha/i.test(body.slice(0, 3000))) {
        blocked = true;
        throw new Error(`the site's bot protection challenged the scanner (HTTP ${res.status}, captcha page) - BOT-CHALLENGE`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return body;
    } catch (e) {
      lastErr = e;
      if (i < tries) await sleep(blocked ? 30000 * i : 1500 * i); // 30s, then 60s when challenged
    }
  }
  throw new Error(`${url}: ${lastErr.message}`);
}

// ---------- HTML -> text ----------

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', euro: '€', pound: '£' };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    return ENT[e.toLowerCase()] ?? m;
  });

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?<![\\w-])${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? (m[2] ?? m[3] ?? '') : '';
};

const fileOf = (u) => {
  try {
    const f = decodeURIComponent(new URL(u, SITE).pathname.split('/').pop());
    return f.replace(/-\d+x\d+(?=\.\w+$)/, '').replace(/-scaled(?=\.\w+$)/, '');
  } catch { return u; }
};

const normHref = (raw) => {
  const h = decode((raw || '').trim());
  if (!h || h.startsWith('javascript:')) return '';
  if (h.startsWith('#')) return h.length > 40 ? '' : h;
  try {
    const u = new URL(h, SITE);
    u.searchParams.delete('ver');
    const sameSite = u.hostname === 'www.primearenaholdings.com' || u.hostname === 'primearenaholdings.com';
    const hash = u.hash.length > 40 ? '' : u.hash;
    return sameSite ? u.pathname + u.search + hash : u.origin + u.pathname + u.search + hash;
  } catch { return h; }
};

const stripTags = (s) => s.replace(/<[^>]+>/g, ' ');

function collectAssets(html) {
  const found = new Set();
  const re = /https?:(?:\\?\/){2}[^"'()\s<>\\]*(?:\\?\/)wp-content(?:\\?\/)uploads(?:\\?\/)[^"'()\s<>]*?\.(?:jpe?g|png|gif|webp|svg|avif|mp4|webm|mov|pdf|docx?|xlsx?|pptx?)/gi;
  for (const m of html.matchAll(re)) found.add(fileOf(m[0].replace(/\\\//g, '/')));
  return [...found].sort();
}

function bodyToText(html) {
  let h = html;
  const assets = collectAssets(h);
  // media
  h = h.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = [attr(tag, 'data-lazy-src'), attr(tag, 'data-src'), attr(tag, 'src')].find((s) => s && !s.startsWith('data:'));
    if (!src) return '';
    const alt = decode(attr(tag, 'alt')).trim();
    return `\n[image: ${fileOf(src)}${alt ? ' | ' + alt : ''}]\n`;
  });
  h = h.replace(/<iframe\b[^>]*>/gi, (tag) => {
    const src = attr(tag, 'data-lazy-src') || attr(tag, 'data-src') || attr(tag, 'src');
    return src && !src.startsWith('about:') ? `\n[embed: ${normHref(src)}]\n` : '';
  });
  h = h.replace(/<(?:video|source)\b[^>]*>/gi, (tag) => {
    const src = attr(tag, 'src');
    return src ? `\n[video: ${fileOf(src)}]\n` : '';
  });
  // links
  h = h.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, inner) => {
    const href = normHref(attr('<a ' + attrs + '>', 'href'));
    const text = stripTags(inner).replace(/\s+/g, ' ').trim();
    if (!href) return ` ${text} `;
    // keep any [image: ...] markers that were inside the link
    const markers = (inner.match(/\[(?:image|embed|video): [^\]]*\]/g) || []).join(' ');
    const label = text.replace(/\[(?:image|embed|video): [^\]]*\]/g, '').trim();
    return ` ${markers} ${label} (→ ${href}) `;
  });
  // structure
  h = h.replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n\n${'#'.repeat(Number(n))} `);
  h = h.replace(/<li\b[^>]*>/gi, '\n- ');
  h = h.replace(/<\/?(?:p|div|section|ul|ol|li|tr|td|th|table|h[1-6]|br|blockquote|figure|figcaption|button|article|aside|nav|label|select|option)\b[^>]*>/gi, '\n');
  h = stripTags(h);
  h = decode(h);
  const lines = h
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean);
  const out = [];
  for (const l of lines) if (out[out.length - 1] !== l) out.push(l); // drop consecutive duplicates (desktop/mobile copies)
  return { text: out.join('\n'), assets };
}

// WPForms puts a hidden anti-spam decoy ("honeypot") field into every form. Its label is a random jumble of the
// form's own label words (e.g. "Email Name Message") and it sits at a random spot in the form, both reshuffled on
// every page load - so without this, all three form pages looked "changed" on every single scan.
// WPForms hides the decoy with a small inline script that names its id:
//   '#wpforms-1941-field_5-container { position: absolute !important; ... z-index: -1000 !important; ... }'
// We collect those ids and drop the matching containers (a label and an input, no nested <div>s) before reading text.
function stripFormHoneypots(html) {
  const ids = new Set();
  for (const m of html.matchAll(/#(wpforms-\d+-field_\d+-container)\s*\{\s*position:\s*absolute\s*!important/gi)) ids.add(m[1]);
  let h = html;
  for (const id of ids) h = h.replace(new RegExp(`<div\\b[^>]*\\bid=["']${id}["'][^>]*>[\\s\\S]*?<\\/div>`, 'gi'), '');
  return h;
}

function splitPage(html) {
  let h = stripFormHoneypots(html);
  const title = decode(stripTags((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')).replace(/\s+/g, ' ').trim();
  const descTag = (h.match(/<meta\b[^>]*name=["']description["'][^>]*>/i) || [''])[0];
  const desc = decode(attr(descTag, 'content')).trim();
  const ogTag = (h.match(/<meta\b[^>]*property=["']og:image["'][^>]*>/i) || [''])[0];
  const og = fileOf(attr(ogTag, 'content') || '') || '';
  h = h.replace(/<head[\s\S]*?<\/head>/i, '');
  h = h.replace(/<!--[\s\S]*?-->/g, '');
  h = h.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, '');
  const chromeParts = [];
  h = h.replace(/<(header|footer)\b[\s\S]*?<\/\1>/gi, (m) => { chromeParts.push(m); return '\n'; });
  return { title, desc, og, body: h, chrome: chromeParts.join('\n') };
}

function renderPage(url, parts, body, common) {
  const { assets } = body;
  // lines that appear on (nearly) every page are menus/banners - they are tracked once in _site-chrome.txt
  const text = body.text.split('\n').filter((l) => !common.has(l)).join('\n');
  return [
    `URL: ${url}`,
    `TITLE: ${parts.title}`,
    `DESCRIPTION: ${parts.desc}`,
    `SHARE-IMAGE: ${parts.og}`,
    '---',
    text,
    '---',
    `FILES USED ON PAGE: ${assets.join(', ') || '(none)'}`,
    '',
  ].join('\n');
}

// ---------- discovery ----------

const slugOf = (url) => {
  const p = new URL(url).pathname.replace(/^\/+|\/+$/g, '');
  return (p ? p.replace(/\//g, '__') : 'home').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
};

async function discover() {
  const urls = new Map(); // url -> lastmod
  let complete = true;
  const idx = await fetchText(`${SITE}/sitemap_index.xml`);
  const subs = [...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const peek = (t) => JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 250));
  if (subs.length === 0) errors.push(`Sitemap index had no <loc> entries (${idx.length} bytes). It starts with: ${peek(idx)}`);
  for (const s of subs) {
    if (/(?:author|category|tag)-sitemap/i.test(s)) continue; // just lists of posts we already track
    try {
      await sleep(DELAY_MS);
      const xml = await fetchText(s);
      if (!/<url>/.test(xml)) errors.push(`Sitemap ${s} had no <url> entries (${xml.length} bytes). It starts with: ${peek(xml)}`);
      for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
        const loc = (m[1].match(/<loc>([^<]+)<\/loc>/) || [])[1];
        const last = (m[1].match(/<lastmod>([^<]+)<\/lastmod>/) || [])[1] || '';
        if (loc) urls.set(loc.trim().replace(/\/$/, '') || SITE, last.trim());
      }
    } catch (e) {
      complete = false;
      errors.push(`Could not read sitemap ${s}: ${e.message}`);
    }
  }
  // the homepage is always scanned even if a sitemap omits it
  urls.set(SITE, urls.get(SITE) ?? '');
  return { urls, complete, subs };
}

// ---------- state files ----------

async function writeIfChanged(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  let old = null;
  try { old = await readFile(file, 'utf8'); } catch { /* new */ }
  if (old !== content) await writeFile(file, content, 'utf8');
}

async function scanMedia() {
  // Newest 100 uploads. Merged with what we saw before so older entries never "disappear".
  const file = path.join(STATE, '_media.txt');
  const lines = new Map();
  try {
    for (const l of (await readFile(file, 'utf8')).split('\n')) {
      const id = l.split(' | ')[0];
      if (/^\d+$/.test(id)) lines.set(id, l);
    }
  } catch { /* first run */ }
  try {
    const json = JSON.parse(await fetchText(`${SITE}/wp-json/wp/v2/media?per_page=100&orderby=date&order=desc&_fields=id,date,modified,mime_type,source_url,title`));
    for (const m of json) {
      lines.set(String(m.id), `${m.id} | uploaded ${m.date} | modified ${m.modified} | ${m.mime_type} | ${fileOf(m.source_url)} | ${decode(stripTags(m.title?.rendered || ''))}`);
    }
  } catch (e) {
    errors.push(`Could not read media library list: ${e.message}`);
    return;
  }
  const sorted = [...lines.entries()].sort((a, b) => Number(b[0]) - Number(a[0])).map(([, l]) => l);
  await writeIfChanged(file, sorted.join('\n') + '\n');
}

// ---------- git helpers & report ----------

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 });

const LABELS = {
  '_site-chrome.txt': 'Site-wide header & footer (menu, footer links - shows on every page)',
  '_sitemap.txt': 'Sitemap "last modified" dates (a page was edited if its date moved)',
  '_media.txt': 'Media library (new or changed uploaded images/files)',
};

function cleanDiff(raw) {
  return raw
    .split('\n')
    .filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l))
    .map((l) => (l.startsWith('@@') ? '···' : l))
    .join('\n')
    .trim();
}

const clip = (s) => (s.length > MAX_DIFF_CHARS ? s.slice(0, MAX_DIFF_CHARS) + '\n…(truncated)' : s);

function keywordHits(rawDiff) {
  // added/removed lines only, minus git's "--- a/file" / "+++ b/file" headers (list items like "+- ..." are kept)
  const changed = rawDiff
    .split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(?:\+\+\+|---) [ab]\//.test(l))
    .map((l) => l.slice(1))
    .join('\n');
  const hits = new Set();
  for (const re of KEYWORD_RES) for (const m of changed.matchAll(re)) hits.add(m[0].toLowerCase());
  return [...hits];
}

function headerOf(rel, firstLine) {
  const name = path.basename(rel);
  if (LABELS[name]) return LABELS[name];
  const m = (firstLine || '').match(/^URL: (.*)$/);
  return m ? m[1] : rel;
}

function buildReport(statusLines, meta) {
  const sections = { NEW: [], CHANGED: [], REMOVED: [] };
  for (const line of statusLines) {
    const code = line.slice(0, 2);
    const rel = line.slice(3).trim().replace(/^"|"$/g, '');
    const abs = path.join(ROOT, rel);
    if (code === '??' || code.includes('A')) {
      const txt = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
      sections.NEW.push({ title: headerOf(rel, txt.split('\n')[0]), keywords: keywordHits(txt.split('\n').map((l) => '+' + l).join('\n')), body: clip(txt.trim()) });
    } else if (code.includes('D')) {
      let first = '';
      try { first = git('show', `HEAD:${rel}`).split('\n')[0]; } catch { /* ignore */ }
      sections.REMOVED.push({ title: headerOf(rel, first), keywords: [], body: '(page no longer found in the sitemap)' });
    } else {
      const wordDiff = git('diff', '--no-color', '-U1', '--word-diff=plain', '--word-diff-regex=[^[:space:]]+', '--', rel);
      const lineDiff = git('diff', '--no-color', '-U0', '--', rel);
      sections.CHANGED.push({ title: headerOf(rel, existsSync(abs) ? '' : ''), rel, keywords: keywordHits(lineDiff), body: clip(cleanDiff(wordDiff)) });
    }
  }
  // give CHANGED entries their URLs
  for (const c of sections.CHANGED) {
    if (c.title === c.rel || !c.title) {
      try { c.title = headerOf(c.rel, git('show', `HEAD:${c.rel}`).split('\n')[0]); } catch { /* keep */ }
    }
  }
  const total = sections.NEW.length + sections.CHANGED.length + sections.REMOVED.length;
  const out = [];
  out.push(`# Prime Arena scan - ${meta.when}`);
  out.push(`Scanned ${meta.pageCount} pages/posts. ${total} item(s) differ from the previous scan.`);
  out.push('Diff legend: [-removed words-] {+added words+}. "···" marks a gap between changed spots.');
  out.push('');
  for (const [label, items] of [['NEW', sections.NEW], ['CHANGED', sections.CHANGED], ['REMOVED', sections.REMOVED]]) {
    if (!items.length) continue;
    out.push(`## ${label} (${items.length})`);
    for (const it of items) {
      out.push(`### ${it.title}`);
      if (it.keywords.length) out.push(`Important-word hits: ${[...new Set(it.keywords)].join(', ')}`);
      out.push('```');
      out.push(it.body);
      out.push('```');
      out.push('');
    }
  }
  if (errors.length) {
    out.push(`## SCAN PROBLEMS (${errors.length})`);
    for (const e of errors) out.push(`- ${e}`);
  }
  return { text: out.join('\n'), total };
}

// ---------- main ----------

const MAX_FAILED_PAGES = 2; // more than this and we skip the whole scan instead of guessing

function finishWithProblems(when) {
  const text = `# Prime Arena scan - ${when}\n\n## SCAN PROBLEMS (${errors.length})\n${errors.map((e) => '- ' + e).join('\n')}\n`;
  return writeFile(path.join(ROOT, 'report.md'), text).then(() => {
    console.log(text);
    process.exit(20);
  });
}

async function main() {
  const isBaseline = !existsSync(path.join(STATE, '_meta.json'));
  const when = new Date().toLocaleString('en-IE', { timeZone: 'Europe/Dublin', dateStyle: 'full', timeStyle: 'short' });
  await mkdir(PAGES, { recursive: true });

  const { urls, complete, subs } = await discover();
  if (urls.size < 3) {
    errors.push('Sitemap returned almost no pages - skipped this scan so nothing is wrongly reported as removed.');
    return finishWithProblems(when);
  }

  // 1. download everything into memory first (nothing is saved until we know the scan was healthy)
  const pages = new Map(); // slug -> { url, parts, body }
  const failed = [];
  for (const url of [...urls.keys()].sort()) {
    try {
      await sleep(DELAY_MS);
      const parts = splitPage(await fetchText(url));
      pages.set(slugOf(url), { url, parts, body: bodyToText(parts.body) });
    } catch (e) {
      failed.push(slugOf(url));
      errors.push(`Could not fetch ${url}: ${e.message} (previous copy kept)`);
    }
  }
  if (failed.length > MAX_FAILED_PAGES) {
    errors.push(`${failed.length} pages failed to download - skipped this scan to avoid false alarms. Nothing was saved.`);
    return finishWithProblems(when);
  }

  // 2. work out which lines are on (nearly) every page: menus, popups, cookie banner
  const counts = new Map();
  for (const p of pages.values()) for (const l of new Set(p.body.text.split('\n'))) counts.set(l, (counts.get(l) || 0) + 1);
  const threshold = Math.max(3, Math.ceil(pages.size * 0.9));
  const common = new Set([...counts].filter(([, c]) => c >= threshold).map(([l]) => l));

  // 3. save everything
  const sitemapLines = [...urls.entries()].sort().map(([u, l]) => `${u}  last-modified: ${l || 'n/a'}`);
  sitemapLines.push('', `Sitemaps: ${subs.filter((s) => !/(?:author|category|tag)-sitemap/i.test(s)).join(', ')}`);
  await writeIfChanged(path.join(STATE, '_sitemap.txt'), sitemapLines.join('\n') + '\n');

  for (const [slug, p] of pages) {
    await writeIfChanged(path.join(PAGES, `${slug}.txt`), renderPage(p.url, p.parts, p.body, common));
  }
  const home = pages.get('home');
  if (home) {
    const c = bodyToText(home.parts.chrome);
    const homeCommon = home.body.text.split('\n').filter((l) => common.has(l));
    const rest = [...common].filter((l) => !homeCommon.includes(l)).sort();
    await writeIfChanged(
      path.join(STATE, '_site-chrome.txt'),
      [c.text, '--- also shown on nearly every page (menus, popups, cookie banner) ---', ...homeCommon, ...rest, '', `FILES USED: ${c.assets.join(', ')}`, ''].join('\n'),
    );
  }

  await sleep(DELAY_MS);
  await scanMedia();

  // Pages gone from a *complete* sitemap listing are treated as removed.
  if (complete) {
    const keep = new Set([...urls.keys()].map((u) => `${slugOf(u)}.txt`));
    for (const f of await readdir(PAGES)) if (f.endsWith('.txt') && !keep.has(f)) await rm(path.join(PAGES, f));
  }

  if (isBaseline) {
    await writeFile(path.join(STATE, '_meta.json'), JSON.stringify({ baselineCreated: new Date().toISOString(), site: SITE }, null, 2) + '\n');
    console.log(`BASELINE created with ${pages.size} pages (${common.size} shared menu/banner lines). Commit the state/ folder; future scans compare against it.`);
    process.exit(0);
  }

  const status = git('status', '--porcelain', '-uall', '--', 'state').split('\n').filter(Boolean);
  const { text, total } = buildReport(status, { when, pageCount: pages.size });
  if (total === 0 && errors.length === 0) {
    console.log(`No changes across ${pages.size} pages.`);
    process.exit(0);
  }
  await writeFile(path.join(ROOT, 'report.md'), text + '\n', 'utf8');
  console.log(text);
  process.exit(total > 0 ? 10 : 20);
}

// Run only when started as `node scan.mjs` (the tests import the functions below without scanning anything).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (e) => {
    console.error('Scanner crashed:', e);
    await writeFile(path.join(ROOT, 'report.md'), `# Prime Arena scan problem\n\n## SCAN PROBLEMS (1)\n- ${String(e.message || e)}\n`).catch(() => {});
    process.exit(20);
  });
}

export { stripFormHoneypots, splitPage, bodyToText, keywordHits };
