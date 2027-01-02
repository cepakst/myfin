import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// paths.ts reads the environment on import, so the module is imported after it is isolated
const dir = mkdtempSync(join(tmpdir(), 'myfin-cnb-'));
const cacheDir = join(dir, 'data', 'cache', 'cnb');
let cnb: typeof import('../src/server/cnb.js');

/** Synthetic CNB yearly file with one fixing per given ISO date */
const yearFile = (...dates: string[]) =>
  ['Datum|1 EUR|1 USD', ...dates.map((d) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}|25,000|20,000`)].join('\n') + '\n';

const Y2025 = yearFile('2025-01-02', '2025-12-31');
const STALE_2026 = yearFile('2026-01-02', '2026-12-23');
const FULL_2026 = yearFile('2026-01-02', '2026-12-23', '2026-12-31');

const fileOf = (year: number) => join(cacheDir, `${year}.txt`);
const setSavedAt = (year: number, at: Date) => utimesSync(fileOf(year), at, at);
function cache(year: number, text: string, savedAt: Date) {
  writeFileSync(fileOf(year), text);
  setSavedAt(year, savedAt);
}

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
/** CNB answers by requested year; a year without an answer fails like an offline network */
function serve(byYear: Record<number, string>) {
  fetchMock.mockImplementation(async (url) => {
    const text = byYear[Number(new URL(url).searchParams.get('rok'))];
    if (text === undefined) throw new Error('offline');
    return new Response(text);
  });
}
const fetchedYears = () => fetchMock.mock.calls.map(([url]) => Number(new URL(url).searchParams.get('rok')));

beforeAll(async () => {
  vi.stubEnv('MYFIN_DATA', join(dir, 'data'));
  vi.resetModules();
  cnb = await import('../src/server/cnb.js');
});
beforeEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  fetchMock.mockReset();
  serve({});
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('loadCnbFixings – finished years', () => {
  it('downloads a file saved during December again after the year ends', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, STALE_2026, new Date(2026, 11, 27, 12));
    serve({ 2026: FULL_2026 });

    const first = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
    expect(readFileSync(fileOf(2026), 'utf-8')).toBe(FULL_2026);
    expect(first.fixings.map((f) => f.date)).toContain('2026-12-31');
    expect(first.errors).toEqual([]);

    fetchMock.mockClear();
    const second = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(second.fixings.map((f) => f.date)).toContain('2026-12-31');
    expect(second.errors).toEqual([]);
  });

  it('downloads a file saved on 31 December without the last fixing even when it is recent', async () => {
    vi.setSystemTime(new Date(2027, 0, 1, 1));
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, yearFile('2026-01-02', '2026-12-30'), new Date(2026, 11, 31, 22));
    serve({ 2026: FULL_2026 });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
    expect(r.fixings.map((f) => f.date)).toContain('2026-12-31');
  });

  it('never downloads a complete past year again', async () => {
    vi.setSystemTime(new Date(2027, 5, 1));
    cache(2025, Y2025, new Date(2025, 11, 31, 18));
    cache(2026, FULL_2026, new Date(2026, 11, 31, 18));

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.errors).toEqual([]);
    expect(r.fixings).toHaveLength(5);
  });

  it('warns about a year that stays incomplete and retries only after 6 hours', async () => {
    const now = new Date(2027, 0, 10, 12);
    vi.setSystemTime(now);
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, STALE_2026, new Date(2026, 11, 27));
    serve({ 2026: STALE_2026 });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(r.errors).toEqual([expect.stringContaining('Kurzy ČNB 2026: chybí kurzy z konce roku')]);
    // the write used the real clock; align it with the faked one
    setSavedAt(2026, now);

    fetchMock.mockClear();
    vi.setSystemTime(new Date(2027, 0, 10, 17, 59));
    const cached = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cached.errors).toEqual([expect.stringContaining('chybí kurzy z konce roku')]);

    vi.setSystemTime(new Date(2027, 0, 10, 18, 1));
    await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
  });

  const badAnswers: [string, () => Promise<Response>][] = [
    ['a network failure', async () => { throw new Error('offline'); }],
    ['an HTTP error', async () => new Response(FULL_2026, { status: 503 })],
    ['an HTML page', async () => new Response('<!DOCTYPE html><html><body>Údržba</body></html>')],
    ['rates of another year', async () => new Response(Y2025)],
  ];
  it.each(badAnswers)('keeps the cached rates and file on %s', async (_name, answer) => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, STALE_2026, new Date(2026, 11, 27, 12));
    const savedAt = statSync(fileOf(2026)).mtimeMs;
    fetchMock.mockImplementation(answer);

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
    expect(readFileSync(fileOf(2026), 'utf-8')).toBe(STALE_2026);
    expect(statSync(fileOf(2026)).mtimeMs).toBe(savedAt);
    expect(r.fixings.map((f) => f.date)).toContain('2026-12-23');
    expect(r.errors).toEqual([
      expect.stringMatching(/^Kurzy ČNB 2026: /),
      expect.stringContaining('chybí kurzy z konce roku'),
    ]);
  });

  it('keeps the cached file when the answer is truncated', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, STALE_2026, new Date(2026, 11, 27, 12));
    serve({ 2026: yearFile('2026-01-02', '2026-03-31') });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(readFileSync(fileOf(2026), 'utf-8')).toBe(STALE_2026);
    expect(r.fixings.map((f) => f.date)).toContain('2026-12-23');
    expect(r.errors).toEqual([expect.stringContaining('neúplná'), expect.stringContaining('chybí kurzy z konce roku')]);
  });

  /** The last fixing day is present as a row, but none of its rates is usable */
  const EMPTY_LAST_ROW = '31.12.2026|0,000|\n';

  it('rejects an answer whose rows carry no rates', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));
    serve({ 2026: 'Datum|1 EUR|1 USD\n' + EMPTY_LAST_ROW });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(r.errors).toEqual(['Kurzy ČNB 2026: odpověď neobsahuje kurzy']);
    expect(existsSync(fileOf(2026))).toBe(false);
  });

  it('does not count a row without rates as the last fixing', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, STALE_2026 + EMPTY_LAST_ROW, new Date(2026, 11, 31, 18));
    serve({ 2026: STALE_2026 + EMPTY_LAST_ROW });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
    expect(r.errors).toEqual([expect.stringContaining('chybí kurzy z konce roku')]);
  });

  it('treats a year ending on a weekend as complete with the Friday fixing', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2021, yearFile('2021-12-31'), new Date(2022, 0, 5));
    cache(2022, yearFile('2022-01-03', '2022-12-30'), new Date(2022, 11, 30, 18));

    const r = await cnb.loadCnbFixings(2022, 2022);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.errors).toEqual([]);
  });

  it('downloads a new-year file holding only previous-year rows again once the year is over', async () => {
    vi.setSystemTime(new Date(2028, 0, 5, 12));
    cache(2026, FULL_2026, new Date(2027, 0, 5));
    cache(2027, FULL_2026, new Date(2027, 0, 1, 10));
    const full2027 = yearFile('2027-01-04', '2027-12-31');
    serve({ 2027: full2027 });

    const r = await cnb.loadCnbFixings(2027, 2027);
    expect(fetchedYears()).toEqual([2027]);
    expect(readFileSync(fileOf(2027), 'utf-8')).toBe(full2027);
    expect(r.errors).toEqual([]);
  });

  it('reports an error and writes nothing when there is no cache and the download fails', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    cache(2025, Y2025, new Date(2026, 0, 5));

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(r.errors).toEqual(['Kurzy ČNB 2026: offline']);
    expect(existsSync(fileOf(2026))).toBe(false);
  });
});

describe('loadCnbFixings – current year', () => {
  const now = new Date(2026, 5, 15, 18);

  it('uses a cache under 6 hours old', async () => {
    vi.setSystemTime(now);
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, yearFile('2026-06-12'), new Date(2026, 5, 15, 12, 1));

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.errors).toEqual([]);
  });

  it('downloads again when the cache is older', async () => {
    vi.setSystemTime(now);
    cache(2025, Y2025, new Date(2026, 0, 5));
    cache(2026, yearFile('2026-06-12'), new Date(2026, 5, 15, 11, 59));
    serve({ 2026: yearFile('2026-06-12', '2026-06-15') });

    const r = await cnb.loadCnbFixings(2026, 2026);
    expect(fetchedYears()).toEqual([2026]);
    expect(r.fixings.map((f) => f.date)).toContain('2026-06-15');
    expect(r.errors).toEqual([]);
  });

  it('accepts the previous year returned for a year without fixings yet', async () => {
    vi.setSystemTime(new Date(2027, 0, 1, 10));
    cache(2026, FULL_2026, new Date(2027, 0, 1, 9));
    serve({ 2027: FULL_2026 });

    const r = await cnb.loadCnbFixings(2027, 2027);
    expect(fetchedYears()).toEqual([2027]);
    expect(r.errors).toEqual([]);
    expect(readFileSync(fileOf(2027), 'utf-8')).toBe(FULL_2026);
  });
});
