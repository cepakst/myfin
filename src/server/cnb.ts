import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastFixingDate, parseCnbYear, type CnbFixing } from '../core/fx.js';
import { CACHE_DIR, ensureDir } from './paths.js';

const CNB_URL = 'https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/rok.txt?rok=';
const REFRESH_TTL_MS = 6 * 3600 * 1000;

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': 'myfin/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return await res.text();
}

/** Date of the last fixing of `year` in the file; rows without any rate do not count ('' = none) */
function lastDateOf(text: string, year: number): string {
  let last = '';
  for (const f of parseCnbYear(text)) if (f.date.startsWith(`${year}-`) && f.date > last && Object.keys(f.rates).length) last = f.date;
  return last;
}

const isComplete = (text: string, year: number) => lastDateOf(text, year) >= lastFixingDate(year);

/**
 * A finished year is final only when the cached file contains its last fixing: a file saved during December
 * must be downloaded again after the year ends. Incomplete files are refreshed after the TTL.
 */
function isFresh(text: string, savedAt: Date, year: number): boolean {
  const now = new Date();
  const finished = year < now.getFullYear();
  if (finished && isComplete(text, year)) return true;
  if (finished && savedAt.getFullYear() <= year) return false;
  return now.getTime() - savedAt.getTime() < REFRESH_TTL_MS;
}

/** Loads CNB daily fixings for the given years (cached in data/cache/cnb). */
export async function loadCnbFixings(fromYear: number, toYear: number, log: (m: string) => void = () => {}): Promise<{ fixings: CnbFixing[]; errors: string[] }> {
  const dir = ensureDir(join(CACHE_DIR, 'cnb'));
  const fixings: CnbFixing[] = [];
  const errors: string[] = [];
  const nowYear = new Date().getFullYear();
  // include the previous year so early-January dates have a preceding fixing
  for (let y = fromYear - 1; y <= toYear; y++) {
    const file = join(dir, `${y}.txt`);
    let text = existsSync(file) ? readFileSync(file, 'utf-8') : null;
    if (text === null || !isFresh(text, statSync(file).mtime, y)) {
      try {
        log(`Stahuji kurzy ČNB ${y}`);
        const fetched = await fetchText(CNB_URL + y);
        // an error page, another year's rates or a truncated answer must not replace better cached rates
        // (for the current year without fixings yet, CNB returns the previous year)
        const last = lastDateOf(fetched, y) || (y >= nowYear ? lastDateOf(fetched, y - 1) : '');
        if (!last) throw new Error('odpověď neobsahuje kurzy');
        if (text && last < lastDateOf(text, y)) throw new Error('odpověď je neúplná, ponechány uložené kurzy');
        writeFileSync(file, fetched);
        text = fetched;
      } catch (e) {
        errors.push(`Kurzy ČNB ${y}: ${(e as Error).message}`);
      }
    }
    if (text && y < nowYear && !isComplete(text, y)) errors.push(`Kurzy ČNB ${y}: chybí kurzy z konce roku, jednotný kurz může být nepřesný.`);
    if (text) fixings.push(...parseCnbYear(text));
  }
  return { fixings, errors };
}
