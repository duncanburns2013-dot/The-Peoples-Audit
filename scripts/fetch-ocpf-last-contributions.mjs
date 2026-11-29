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
 * depository list, up to three each when a year came back empty, fired on page
 * load. OCPF rate-limits that within about thirty requests. Worse, its 429 reply
 * carries no CORS header, so in a browser the refusal arrives as a bare
 * TypeError, every caller swallowed it into an empty array, and the UI then
 * reported "no records found" for the rest of the session while the data sat
 * there untouched. Doing the sweep here removes both problems: no CORS from
 * Node, and a nightly job can afford to go slowly.
 *
 * HOW IT WORKS
 *
 * Not one request per filer. The table's year selector covers 2016 to the
 * current year, which is 2,500-odd distinct filers — too many to ask about
 * individually in one night. Instead it pages the contribution feed itself,
 * newest month first, and records the first date it sees for each filer. One
 * page of 1,000 rows settles hundreds of filers at once, OCPF caps pagesize at
 * 1,000, and about 45,000 contributions are filed a month, so a month costs
 * roughly 46 requests and the whole sweep lands near a thousand. It stops early
 * once every filer on the lists has been placed.
 *
 * Output (public/data/ma-ocpf-last-contributions.json):
 *   {
 *     fetchedAt: ISO,
 *     years: ["2026", ...],      // depository report years the filer lists came from
 *     filerCount: number,        // distinct filers across those lists
 *     count: number,             // filers we found a contribution for
 *     monthsSearched: number,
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
 * already on disk, so a night OCPF cuts short still leaves yesterday's dates.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, '..', 'public', 'data', 'ma-ocpf-last-contributions.json');

const OCPF_BASE = 'https://api.ocpf.us';

const FIRST_YEAR = 2016;        // oldest year the table's selector offers
const MONTHS_BACK = 24;         // how far back to look for a last contribution
const PAGE_SIZE = 1000;         // OCPF's ceiling; 5000 is rejected with a 400
const MAX_PAGES_PER_MONTH = 120; // ~45k rows/month observed, so this is slack

// Pacing. OCPF publishes no rate limit and its Retry-After (10s) is shorter than
// the window it actually enforces — honouring that alone just earns another 429.
// So: start gently, wait the larger of Retry-After and an exponential backoff,
// and permanently slow the steady pace each time we are refused.
const GAP_START_MS = 400;
const GAP_MAX_MS = 4000;
const GAP_GROWTH = 1.6;
const MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 30000;
const REQUEST_TIMEOUT_MS = 45000;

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
        const stated = Number(res.headers.get('retry-after'));
        const wait = Math.max(
          Number.isFinite(stated) && stated > 0 ? stated * 1000 : 0,
          BACKOFF_BASE_MS * Math.pow(2, attempt),
        );
        if (attempt === MAX_RETRIES) {
          warnings.push(`${endpoint} gave up after ${res.status} x${MAX_RETRIES + 1}`);
          return null;
        }
        console.log(`[ocpf-last-contrib] ${res.status} — waiting ${Math.round(wait / 1000)}s`);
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
      slowDown();
      if (attempt === MAX_RETRIES) {
        warnings.push(`${endpoint} failed: ${err?.message || String(err)}`);
        return null;
      }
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
 * Every filer the table can show: the union of the depository lists for each
 * year in the selector. A cpfId is stable across years, so a filer who appears
 * in several lists only needs looking up once.
 */
async function fetchFilers(warnings) {
  const now = new Date().getFullYear();
  const ids = new Set();
  const years = [];
  for (let y = now; y >= FIRST_YEAR; y--) {
    const data = await ocpfGet(`/reports/legislative/race/depository/${y}`, warnings);
    if (Array.isArray(data) && data.length > 0) {
      years.push(String(y));
      for (const d of data) if (d.cpfId) ids.add(Number(d.cpfId));
    }
    await pace();
  }
  return { years, ids };
}

/** Inclusive month bounds, n months before today, as YYYY-MM-DD. */
function monthWindow(n) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n + 1, 0));
  const iso = (d) => d.toISOString().slice(0, 10);
  return { start: iso(start), end: iso(end) };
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

  const { years, ids } = await fetchFilers(warnings);
  if (ids.size === 0) {
    warnings.push('depository reports returned no filers; keeping the previous snapshot');
    console.log('[ocpf-last-contrib] no filer list — preserving cache');
    if (previous) await write({ ...previous, preservedFromCache: true, warnings });
    else await write({
      fetchedAt: new Date().toISOString(), years: [], filerCount: 0, count: 0,
      monthsSearched: 0, preservedFromCache: false, warnings, dates: {},
    });
    return;
  }
  console.log(`[ocpf-last-contrib] ${ids.size} filers across ${years.length} depository years`);

  // Newest month first. The first time a filer turns up is, by construction, its
  // most recent contribution, so a filer is settled the moment it is seen.
  const found = new Map();
  let monthsSearched = 0;
  let stoppedEarly = false;

  for (let m = 0; m < MONTHS_BACK && found.size < ids.size; m++) {
    const { start, end } = monthWindow(m);
    let page = 0;
    let rows = 0;
    for (; page < MAX_PAGES_PER_MONTH; page++) {
      const data = await ocpfGet(
        `/search/items?searchTypeCategory=A&startDate=${start}&endDate=${end}` +
        `&pagesize=${PAGE_SIZE}&startIndex=${page * PAGE_SIZE + 1}&sortDirection=DESC`,
        warnings,
      );
      if (data === null) { stoppedEarly = true; break; }
      const items = data.items || [];
      rows += items.length;
      for (const it of items) {
        const id = Number(it.filerCpfId);
        if (!id || !ids.has(id)) continue;
        const t = parseOcpfDate(it.date);
        if (!t) continue;
        // Within a month the feed is not ordered, so keep the latest seen; across
        // months the newest-first walk means an earlier month never overwrites.
        const prev = found.get(id);
        if (!prev || t > prev.t) {
          found.set(id, {
            t,
            date: it.date || '',
            amount: it.amount || '',
            contributor: it.fullNameReverse || '',
          });
        }
      }
      await pace();
      if (items.length < PAGE_SIZE) break;
    }
    monthsSearched++;
    console.log(`[ocpf-last-contrib] ${start}: ${rows} rows, ${found.size}/${ids.size} filers placed`);
    if (stoppedEarly) {
      warnings.push(`stopped at ${start}: OCPF stopped answering`);
      break;
    }
  }

  const dates = { ...priorDates };
  for (const [id, v] of found) {
    dates[String(id)] = { date: v.date, amount: v.amount, contributor: v.contributor };
  }

  const count = Object.keys(dates).length;
  if (count === 0 && Object.keys(priorDates).length > 0) {
    warnings.push('run produced no dates; keeping the previous snapshot');
    await write({ ...previous, preservedFromCache: true, warnings });
    console.log('[ocpf-last-contrib] empty run — preserved cache');
    return;
  }

  await write({
    fetchedAt: new Date().toISOString(),
    years,
    filerCount: ids.size,
    count,
    monthsSearched,
    preservedFromCache: false,
    warnings,
    dates,
  });
  console.log(`[ocpf-last-contrib] wrote ${count} dates for ${ids.size} filers over ${monthsSearched} months`);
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
