#!/usr/bin/env node
/**
 * fetch-ocpf-last-contributions.mjs
 *
 * Builds the "Last Contribution" column for the Legislators table as a static
 * snapshot, so the browser never has to ask OCPF for it.
 *
 * WHY THIS EXISTS
 *
 * The page used to fetch this per row: one OCPF request for every filer on the
 * depository list — 400-odd of them, up to three each when a year came back
 * empty — fired on page load. OCPF rate-limits that within about thirty
 * requests. Worse, its 429 reply carries no CORS header, so in a browser the
 * refusal arrives as a bare TypeError, every caller swallowed it into an empty
 * array, and the UI then reported "no records found" for the rest of the
 * session while the data sat there untouched. Doing the sweep here instead
 * removes both problems: no CORS from Node, and a nightly job can afford to go
 * slowly.
 *
 * Output (public/data/ma-ocpf-last-contributions.json):
 *   {
 *     fetchedAt: ISO,
 *     year: "2026",              // depository report year the filer list came from
 *     count: number,             // filers with a date
 *     filerCount: number,        // filers asked about
 *     preservedFromCache: bool,
 *     warnings: [],
 *     dates: {
 *       "15431": { date: "11/25/2026", amount: "$500.00", contributor: "SMITH, JANE" },
 *       ...
 *     }
 *   }
 *
 * Same resilience rules as the other fetch scripts: never throws, and never
 * replaces a good snapshot with an empty one. A partial run merges into what is
 * already on disk rather than discarding it, so a night that OCPF cuts short
 * still leaves yesterday's dates in place.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, '..', 'public', 'data', 'ma-ocpf-last-contributions.json');

const OCPF_BASE = 'https://api.ocpf.us';

// Pacing. OCPF gives no published rate limit and its Retry-After (10s) is shorter
// than the window it actually enforces — honouring that alone just earns another
// 429. So: start gently, wait the larger of Retry-After and an exponential backoff,
// and permanently slow the steady pace each time we are refused. A nightly job has
// the time; what it cannot afford is to be cut off halfway through.
const GAP_START_MS = 400;
const GAP_MAX_MS = 4000;
const GAP_GROWTH = 1.6;
const MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 30000;
const REQUEST_TIMEOUT_MS = 30000;

let gapMs = GAP_START_MS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pace = () => sleep(gapMs);

/** Called on every refusal: the pace we were using was too fast, so ease off. */
function slowDown() {
  const next = Math.min(Math.round(gapMs * GAP_GROWTH), GAP_MAX_MS);
  if (next !== gapMs) {
    gapMs = next;
    console.log(`[ocpf-last-contrib] easing off to ${gapMs}ms between requests`);
  }
}

/** One OCPF request, with backoff on refusal. Returns null when it never lands. */
async function ocpfGet(endpoint, warnings) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${OCPF_BASE}${endpoint}`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        slowDown();
        // Take the longer of what OCPF asks for and our own backoff. Its
        // Retry-After says 10s but the window it enforces is longer, so obeying
        // the header on its own walks straight into the next refusal.
        const stated = Number(res.headers.get('retry-after'));
        const wait = Math.max(
          Number.isFinite(stated) && stated > 0 ? stated * 1000 : 0,
          BACKOFF_BASE_MS * Math.pow(2, attempt),
        );
        if (attempt === MAX_RETRIES) {
          warnings.push(`${endpoint} gave up after ${res.status} x${MAX_RETRIES + 1}`);
          return null;
        }
        console.log(`[ocpf-last-contrib] ${res.status} on ${endpoint} — waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (!res.ok) {
        warnings.push(`${endpoint} returned ${res.status}`);
        return null;
      }
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (attempt === MAX_RETRIES) {
        warnings.push(`${endpoint} failed: ${err?.message || String(err)}`);
        return null;
      }
      slowDown();
      await sleep(BACKOFF_BASE_MS * Math.pow(2, attempt));
    }
  }
  return null;
}

/** OCPF dates are M/D/YYYY, which does not sort as a string. */
function parseOcpfDate(str) {
  if (!str) return 0;
  const p = String(str).split('/');
  return p.length === 3 ? new Date(+p[2], +p[0] - 1, +p[1]).getTime() : 0;
}

/**
 * The filer list, from the depository report. Mirrors fetchLegislatorFinances
 * in src/services/api.js: state races are even years, so try the current year
 * first and fall back through recent even years.
 */
async function fetchFilers(warnings) {
  const now = new Date().getFullYear();
  const years = [String(now)];
  for (let y = now; y >= now - 4; y--) {
    if (y % 2 === 0 && !years.includes(String(y))) years.push(String(y));
  }
  for (const yr of years) {
    const data = await ocpfGet(`/reports/legislative/race/depository/${yr}`, warnings);
    if (Array.isArray(data) && data.length > 0) {
      return {
        year: yr,
        filers: data
          .map((d) => ({ cpfId: d.cpfId, receipts: parseFloat(d.receiptsYtdNumeric) || 0 }))
          .filter((f) => f.cpfId),
      };
    }
    await pace();
  }
  return { year: null, filers: [] };
}

/**
 * Newest contribution for one filer. Walks back a year at a time because a
 * filer with nothing this year still has a last contribution worth showing.
 * Returns null when the filer has no contributions in the window, and the
 * string 'refused' when OCPF stopped answering — the two must not be confused,
 * or a refusal gets cached as "this filer never raised anything".
 */
async function fetchLast(cpfId, warnings) {
  const today = new Date().toISOString().slice(0, 10);
  const currentYear = new Date().getFullYear();

  for (let yr = currentYear; yr >= currentYear - 2; yr--) {
    const start = `${yr}-01-01`;
    const end = yr === currentYear ? today : `${yr}-12-31`;
    const before = warnings.length;
    const data = await ocpfGet(
      `/search/items?searchTypeCategory=A&cpfId=${cpfId}&startDate=${start}&endDate=${end}` +
      '&pagesize=100&startIndex=1&sortDirection=DESC',
      warnings,
    );
    if (data === null) return warnings.length > before ? 'refused' : null;

    const items = data.items || [];
    if (items.length === 0) {
      await pace();
      continue;
    }

    let newest = items[0];
    let newestTime = parseOcpfDate(newest.date);
    for (const item of items) {
      const t = parseOcpfDate(item.date);
      if (t > newestTime) { newest = item; newestTime = t; }
    }
    return {
      date: newest.date || '',
      amount: newest.amount || '',
      contributor: newest.fullNameReverse || '',
    };
  }
  return null;
}

async function readPrevious() {
  try {
    return JSON.parse(await readFile(OUTPUT_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function write(payload) {
  await mkdir(dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

async function main() {
  const warnings = [];
  const previous = await readPrevious();
  const priorDates = previous?.dates && typeof previous.dates === 'object' ? previous.dates : {};

  const { year, filers } = await fetchFilers(warnings);
  if (filers.length === 0) {
    warnings.push('depository report returned no filers; keeping the previous snapshot');
    console.log('[ocpf-last-contrib] no filer list — preserving cache');
    if (previous) {
      await write({ ...previous, preservedFromCache: true, warnings });
    } else {
      await write({
        fetchedAt: new Date().toISOString(),
        year: null, count: 0, filerCount: 0,
        preservedFromCache: false, warnings, dates: {},
      });
    }
    return;
  }

  // Richest filers first: if the run is cut short, the rows most people look at
  // are the ones that got refreshed.
  const ordered = [...filers].sort((a, b) => b.receipts - a.receipts);
  const dates = { ...priorDates };
  let fetched = 0;
  let refused = 0;

  for (const f of ordered) {
    const result = await fetchLast(f.cpfId, warnings);
    if (result === 'refused') {
      refused++;
      // A handful of refusals mid-run is noise; a wall of them means OCPF has
      // shut the door and the rest of the night would be wasted.
      if (refused >= 10) {
        warnings.push(`stopped after ${refused} refusals at filer ${fetched} of ${ordered.length}`);
        break;
      }
      continue;
    }
    if (result) dates[String(f.cpfId)] = result;
    else delete dates[String(f.cpfId)];
    fetched++;
    if (fetched % 50 === 0) console.log(`[ocpf-last-contrib] ${fetched}/${ordered.length}`);
    await pace();
  }

  const count = Object.keys(dates).length;
  // Never trade a populated snapshot for an empty one.
  if (count === 0 && Object.keys(priorDates).length > 0) {
    warnings.push('run produced no dates; keeping the previous snapshot');
    await write({ ...previous, preservedFromCache: true, warnings });
    console.log('[ocpf-last-contrib] empty run — preserved cache');
    return;
  }

  await write({
    fetchedAt: new Date().toISOString(),
    year,
    count,
    filerCount: ordered.length,
    preservedFromCache: false,
    warnings,
    dates,
  });
  console.log(`[ocpf-last-contrib] wrote ${count} dates for ${ordered.length} filers (year ${year})`);
  if (warnings.length) {
    console.log('[ocpf-last-contrib] warnings:');
    for (const w of warnings.slice(0, 20)) console.log('  - ' + w);
    if (warnings.length > 20) console.log(`  ... and ${warnings.length - 20} more`);
  }
}

main().catch(async (err) => {
  // Unlike the other fetchers, do NOT write an empty stub here: this file is
  // additive and a stub would wipe every date the previous runs collected.
  console.error('[ocpf-last-contrib] fatal:', err);
  const previous = await readPrevious();
  if (previous) {
    await write({
      ...previous,
      preservedFromCache: true,
      warnings: [`fatal: ${err?.message || String(err)}`],
    });
  }
  process.exit(0);
});
