import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { computeInsights } from '../src/core/analytics/insights.js';
import { computePerformance, xirr } from '../src/core/analytics/performance.js';
import { makePriceProvider, type PriceProvider } from '../src/core/analytics/prices.js';
import { runFifo } from '../src/core/fifo.js';
import { buildLedger } from '../src/core/parsers/index.js';
import { parseDegiroAccount, parseDegiroTransactions } from '../src/core/parsers/degiro.js';
import { parseXtbXlsx } from '../src/core/parsers/xtb.js';
import { securitiesYearReport } from '../src/core/tax/securities.js';
import { emptyLedger } from '../src/core/types.js';
import { fakeConv } from './helpers.js';

const TX_HEADER =
  'Date,Time,Product,ISIN,Reference exchange,Venue,Quantity,Price,,Local value,,Value EUR,Exchange rate,AutoFX Fee,Transaction and/or third party fees EUR,Total EUR,Order ID';

describe('Degiro parser', () => {
  it('parses trades, fees and corporate actions', () => {
    const csv = [
      TX_HEADER,
      '05-01-2021,15:30,ACME CORP,US0000000001,NDQ,XNAS,10,"100,00",USD,"-1000,00",USD,"-820,00","1,22","-2,05","-1,00","-823,05",ord-1',
      '10-06-2022,07:00,ACME CORP,US0000000001,NDQ,,-10,"0,00",USD,"0,00",USD,"0,00",,,,"0,00",',
      '10-06-2022,07:00,ACME CORP,US0000000001,NDQ,,40,"0,00",USD,"0,00",USD,"0,00",,,,"0,00",',
      '01-03-2023,07:00,OLD CO,US0000000002,NDQ,,-5,"0,00",USD,"0,00",USD,"0,00",,,,"0,00",',
      '01-03-2023,07:00,NEW CO,US0000000003,NDQ,,10,"0,00",USD,"0,00",USD,"0,00",,,,"0,00",',
    ].join('\n');
    const l = emptyLedger();
    parseDegiroTransactions(csv, l);
    expect(l.trades).toHaveLength(1);
    const t = l.trades[0];
    expect(t).toMatchObject({ date: '2021-01-05', quantity: 10, price: 100, currency: 'USD', amount: 1000, orderId: 'ord-1' });
    expect(t.fees).toEqual([
      { amount: 1, currency: 'EUR' },
      { amount: 2.05, currency: 'EUR' },
    ]);
    expect(l.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'SPLIT', instrumentId: 'US0000000001', ratio: 4 }),
        expect.objectContaining({ kind: 'CONVERSION', fromId: 'US0000000002', toId: 'US0000000003', ratio: 2 }),
      ]),
    );
  });

  it('parses dividends, withholding, fees and nets reversals', () => {
    const csv = [
      'Date,Time,Value date,Product,ISIN,Description,FX,Change,,Balance,,Order Id',
      '15-03-2024,08:00,14-03-2024,ACME CORP,US0000000001,Dividend,,USD,"10,00",USD,"10,00",',
      '15-03-2024,08:00,14-03-2024,ACME CORP,US0000000001,Dividend Tax,,USD,"-1,50",USD,"8,50",',
      '16-03-2024,08:00,14-03-2024,ACME CORP,US0000000001,Dividend,,USD,"-10,00",USD,"-1,50",',
      '16-03-2024,08:00,14-03-2024,ACME CORP,US0000000001,Dividend,,USD,"12,00",USD,"10,50",',
      '01-04-2024,08:00,01-04-2024,,,DEGIRO Exchange Connection Fee 2024 (Nasdaq),,EUR,"-2,50",EUR,"0,00",',
      '02-04-2024,08:00,02-04-2024,,,Deposit,,EUR,"1000,00",EUR,"1000,00",',
      '03-04-2024,08:00,03-04-2024,,,Something unexpected,,EUR,"1,00",EUR,"1000,00",',
    ].join('\n');
    const l = emptyLedger();
    parseDegiroAccount(csv, l);
    const div = l.cash.filter((c) => c.kind === 'DIVIDEND');
    expect(div).toHaveLength(1);
    expect(div[0]).toMatchObject({ amount: 12, date: '2024-03-14', currency: 'USD' });
    expect(l.cash.find((c) => c.kind === 'DIVIDEND_TAX')?.amount).toBe(-1.5);
    expect(l.cash.find((c) => c.kind === 'FEE')).toMatchObject({ amount: -2.5, feeCategory: 'EXCHANGE_CONNECTION' });
    expect(l.cash.find((c) => c.kind === 'DEPOSIT')?.amount).toBe(1000);
    expect(l.warnings).toHaveLength(1);
  });

  it('rejects unknown header', () => {
    expect(() => parseDegiroTransactions('foo,bar\n1,2', emptyLedger())).toThrow();
  });
});

describe('Degiro cash take-over', () => {
  const ACC_HEADER = 'Date,Time,Value date,Product,ISIN,Description,FX,Change,,Balance,,Order Id';
  const ISIN = 'US0000000021';
  const CS = 'Korporátní akce hotovostní vypořádání akcie';

  const amt = (n: number) => `"${n.toFixed(2).replace('.', ',')}"`;
  /** Transactions row; without an order id it is a corporate action */
  const tx = (date: string, qty: number, price: number, orderId = '', isin = ISIN) =>
    `${date},07:00,TARGET CO,${isin},NDQ,,${qty},${amt(price)},USD,${amt(-qty * price)},USD,${amt(-qty * price)},"1,00","0,00","0,00",${amt(-qty * price)},${orderId}`;
  const acc = (date: string, valueDate: string, desc: string, change: number, currency = 'USD', isin = ISIN) =>
    `${date},08:00,${valueDate},TARGET CO,${isin},${desc},,${currency},${amt(change)},${currency},"0,00",`;
  const removal = (qty = -10) => tx('10-05-2023', qty, 0);

  function parse(txRows: string[], accRows: string[]) {
    const l = emptyLedger();
    parseDegiroTransactions([TX_HEADER, ...txRows].join('\n'), l);
    parseDegiroAccount([ACC_HEADER, ...accRows].join('\n'), l);
    return l;
  }
  const corporate = (l: ReturnType<typeof emptyLedger>) => l.cash.filter((c) => c.kind === 'CORPORATE_CASH');
  const sales = (l: ReturnType<typeof emptyLedger>) => l.trades.filter((t) => t.quantity < 0);
  const noPrices: PriceProvider = { price: () => null, hasMarket: () => false };

  it('turns the cash into proceeds of the zero-price sale and the result is a gain', async () => {
    // ten other round trips with small losses, so that the "worst trades" list is full without the take-over
    const others = Array.from({ length: 10 }, (_, i) => {
      const isin = `US00000001${String(i).padStart(2, '0')}`;
      return [tx('05-01-2022', 1, 10, `b${i}`, isin), tx('06-01-2022', -1, 9, `s${i}`, isin)];
    }).flat();
    const txCsv = [TX_HEADER, removal(-15), tx('03-03-2022', 5, 60, 'buy-2'), tx('02-02-2021', 10, 40, 'buy-1'), ...others].join('\n');
    const accCsv = [
      ACC_HEADER,
      acc('15-05-2023', '10-05-2023', CS, 1500),
      acc('10-05-2023', '10-05-2023', `Delisting: Prodej 15 TARGET CO@0 USD (${ISIN})`, 0),
    ].join('\n');
    const enc = (s: string) => new TextEncoder().encode(s);
    const l = await buildLedger([
      { name: 'Transactions.csv', data: enc(txCsv) },
      { name: 'Account.csv', data: enc(accCsv) },
    ]);

    expect(l.warnings).toEqual([]);
    expect(corporate(l)).toEqual([]);
    const sale = l.trades.find((t) => t.instrumentId === ISIN && t.quantity < 0)!;
    expect(sale).toMatchObject({ date: '2023-05-10', quantity: -15, price: 100, amount: 1500, currency: 'USD' });

    const fifo = runFifo(l, fakeConv);
    expect(fifo.warnings).toEqual([]);
    const rs = fifo.realizations.filter((r) => r.instrumentId === ISIN);
    expect(rs.map((r) => [r.qty, r.proceedsCzk, r.costCzk, r.gainCzk])).toEqual([
      [10, 20000, 8000, 12000],
      [5, 10000, 6000, 4000],
    ]);

    const i = computeInsights(l, fifo.realizations, [], noPrices, fakeConv, '2024-01-01');
    const best = i.bestTrades[0];
    expect(best).toMatchObject({ instrumentId: ISIN, gainCzk: 16000 });
    expect(best.gainPct).toBeCloseTo(16000 / 14000, 6);
    expect(i.worstTrades).toHaveLength(10);
    expect(i.worstTrades.map((t) => t.instrumentId)).not.toContain(ISIN);
    expect(i.years.find((y) => y.year === 2023)).toMatchObject({ lossesCzk: 0, gainsCzk: 16000 });
  });

  it('keeps cash without a matching sale as corporate cash with one warning', () => {
    const l = parse([tx('02-02-2021', 10, 40, 'buy-1')], [acc('15-05-2023', '10-05-2023', CS, 1500)]);
    expect(corporate(l)).toHaveLength(1);
    expect(corporate(l)[0]).toMatchObject({ amount: 1500, currency: 'USD', instrumentId: ISIN });
    expect(l.warnings).toHaveLength(1);
    expect(l.warnings[0].message).toContain('nelze přiřadit');
  });

  it('does not match a sale of another instrument or one more than 30 days away', () => {
    for (const rows of [
      [tx('10-05-2023', -10, 0, '', 'US0000000022')],
      [tx('09-04-2023', -10, 0)], // 31 days before the value date
    ]) {
      const l = parse(rows, [acc('15-05-2023', '10-05-2023', CS, 1500)]);
      expect(sales(l)[0]).toMatchObject({ price: 0, amount: 0 });
      expect(corporate(l)).toHaveLength(1);
      expect(l.warnings).toHaveLength(1);
    }
    // 30 days is still accepted
    const l = parse([tx('10-04-2023', -10, 0)], [acc('15-05-2023', '10-05-2023', CS, 1500)]);
    expect(sales(l)[0]).toMatchObject({ amount: 1500 });
    expect(l.warnings).toEqual([]);
  });

  it('shares the cash between several sale rows of one day by quantity', () => {
    const l = parse([removal(-10), removal(-30)], [acc('15-05-2023', '10-05-2023', CS, 2000)]);
    expect(sales(l).map((t) => [t.quantity, t.price, t.amount]).sort((a, b) => a[2] - b[2])).toEqual([
      [-10, 50, 500],
      [-30, 50, 1500],
    ]);
    expect(corporate(l)).toEqual([]);
    expect(l.warnings).toEqual([]);
  });

  it('nets instalments and reversals', () => {
    const l = parse(
      [removal()],
      [
        acc('18-05-2023', '10-05-2023', CS, 900),
        acc('17-05-2023', '10-05-2023', CS, -1000),
        acc('16-05-2023', '10-05-2023', CS, 1000),
        acc('15-05-2023', '10-05-2023', CS, 100),
      ],
    );
    expect(sales(l)[0]).toMatchObject({ price: 100, amount: 1000, currency: 'USD' });
    expect(corporate(l)).toEqual([]);
    expect(l.warnings).toEqual([]);
  });

  it('leaves the sale at 0 after a full reversal', () => {
    const l = parse([removal()], [acc('16-05-2023', '10-05-2023', CS, -1000), acc('15-05-2023', '10-05-2023', CS, 1000)]);
    expect(sales(l)[0]).toMatchObject({ price: 0, amount: 0 });
    expect(corporate(l)).toEqual([]);
    expect(l.warnings).toEqual([]);
  });

  it('keeps a second currency as corporate cash', () => {
    // newest first like the real export: the sale keeps its own currency whatever the row order
    const l = parse([removal()], [acc('16-05-2023', '10-05-2023', CS, 50, 'EUR'), acc('15-05-2023', '10-05-2023', CS, 1000)]);
    expect(sales(l)[0]).toMatchObject({ amount: 1000, currency: 'USD' });
    expect(corporate(l)).toHaveLength(1);
    expect(corporate(l)[0]).toMatchObject({ amount: 50, currency: 'EUR' });
    expect(l.warnings).toHaveLength(1);
  });

  it('nets a reversed payment that has no matching sale or is in a second currency', () => {
    const none = parse([], [acc('16-05-2023', '10-05-2023', CS, -1000), acc('15-05-2023', '10-05-2023', CS, 1000)]);
    expect(corporate(none)).toEqual([]);
    expect(none.warnings).toEqual([]);

    const l = parse(
      [removal()],
      [acc('17-05-2023', '10-05-2023', CS, -900, 'EUR'), acc('16-05-2023', '10-05-2023', CS, 900, 'EUR'), acc('15-05-2023', '10-05-2023', CS, 1000)],
    );
    expect(sales(l)[0]).toMatchObject({ amount: 1000, currency: 'USD' });
    expect(corporate(l)).toEqual([]);

    const negative = parse([removal()], [acc('16-05-2023', '10-05-2023', CS, -1500), acc('15-05-2023', '10-05-2023', CS, 1000)]);
    expect(sales(negative)[0]).toMatchObject({ amount: 0 });
    expect(corporate(negative).map((c) => c.amount)).toEqual([-500]);
  });

  it('takes the currency of the cash when none came in the currency of the sale', () => {
    const l = parse([removal()], [acc('15-05-2023', '10-05-2023', CS, 900, 'EUR')]);
    expect(sales(l)[0]).toMatchObject({ amount: 900, price: 90, currency: 'EUR' });
    expect(l.warnings).toEqual([]);
  });

  it('matches the nearest removal, also when the cash is booked before it', () => {
    const l = parse([removal(), tx('20-04-2023', -5, 0)], [acc('09-05-2023', '09-05-2023', CS, 1000)]);
    expect(sales(l).map((t) => [t.date, t.amount]).sort()).toEqual([
      ['2023-04-20', 0],
      ['2023-05-10', 1000],
    ]);
  });

  it('warns when the cash is booked in another year and keeps the year of the removal', () => {
    const l = parse([tx('28-12-2023', -10, 0)], [acc('03-01-2024', '28-12-2023', CS, 1000)]);
    expect(sales(l)[0]).toMatchObject({ date: '2023-12-28', amount: 1000 });
    expect(l.warnings).toHaveLength(1);
    expect(l.warnings[0].message).toContain('zdaňovací období');
  });

  it('warns about a payment without ISIN', () => {
    const l = parse([removal()], [acc('15-05-2023', '10-05-2023', CS, 1000, 'USD', '')]);
    expect(corporate(l)).toHaveLength(1);
    expect(l.warnings).toHaveLength(1);
    expect(l.warnings[0].message).toContain('bez ISIN');
  });

  it('enters the tax base and the portfolio performance with the real proceeds', () => {
    const l = parse([removal(), tx('02-02-2022', 10, 400, 'buy-1')], [acc('15-05-2023', '10-05-2023', CS, 6000)]);
    const rs = runFifo(l, fakeConv).realizations;
    expect(securitiesYearReport(rs, 2023).taxable).toMatchObject({ incomeCzk: 120000, expensesCzk: 80000, baseCzk: 40000 });
    const perf = computePerformance(l, makePriceProvider(l, new Map()), fakeConv, rs, '2023-12-31');
    expect(perf.total.pnl).toBeCloseTo(40000, 6);
    expect(perf.total.twr).toBeCloseTo(0.5, 6);
  });

  it('keeps a delisting without cash a full loss without a warning', () => {
    const l = parse(
      [removal(), tx('02-02-2021', 10, 40, 'buy-1')],
      [acc('10-05-2023', '10-05-2023', `Delisting: Prodej 10 TARGET CO@0 USD (${ISIN})`, 0)],
    );
    expect(l.warnings).toEqual([]);
    expect(corporate(l)).toEqual([]);
    const rs = runFifo(l, fakeConv).realizations;
    expect(rs.reduce((s, r) => s + r.gainCzk, 0)).toBe(-8000);
  });

  it('does not modify a priced sale without order id or a regular sale', () => {
    for (const row of [tx('10-05-2023', -10, 7), tx('10-05-2023', -10, 7, 'sell-1'), tx('10-05-2023', -10, 0, 'sell-1')]) {
      const before = emptyLedger();
      parseDegiroTransactions([TX_HEADER, row].join('\n'), before);
      const l = parse([row], [acc('15-05-2023', '10-05-2023', CS, 1500)]);
      expect(l.trades).toEqual(before.trades);
      expect(corporate(l)).toHaveLength(1);
      expect(l.warnings).toHaveLength(1);
    }
  });

  it('recognises the English description', () => {
    const l = parse([removal()], [acc('15-05-2023', '10-05-2023', 'Corporate Action Cash Settlement Stock', 1500)]);
    expect(sales(l)[0]).toMatchObject({ price: 150, amount: 1500 });
    expect(l.warnings).toEqual([]);
  });

  it('keeps share costs as corporate cash', () => {
    const l = parse([removal()], [acc('15-05-2023', '10-05-2023', 'Náklady akcie', 3)]);
    expect(sales(l)[0]).toMatchObject({ price: 0, amount: 0 });
    expect(corporate(l)).toHaveLength(1);
    expect(l.warnings).toEqual([]);
  });
});

describe('XTB parser', () => {
  it('parses cash operations sheet', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Cash Operations');
    ws.addRow(['Account', '12345']);
    ws.addRow(['Type', 'Instrument', 'Ticker', 'Category', 'Time', 'Amount', 'ID', 'Comment']);
    ws.addRow(['Stock purchase', 'Acme', 'ACME.US', 'STOCK', new Date(Date.UTC(2024, 0, 10, 14, 0)), -2300, '1', 'OPEN BUY 5 @ 20.00']);
    ws.addRow(['Stock sale', 'Acme', 'ACME.US', 'STOCK', new Date(Date.UTC(2024, 5, 10, 14, 0)), 1500, '2', 'CLOSE BUY 3/5 @ 25.00']);
    ws.addRow(['DIVIDENT', 'Acme', 'ACME.US', 'STOCK', new Date(Date.UTC(2024, 3, 1, 14, 0)), 46, '3', 'ACME.US USD 0.4000/ SHR']);
    ws.addRow(['Withholding Tax', 'Acme', 'ACME.US', 'STOCK', new Date(Date.UTC(2024, 3, 1, 14, 0)), -6.9, '4', 'ACME.US USD WHT 15%']);
    ws.addRow(['Free-funds Interest', '', '', '', new Date(Date.UTC(2024, 4, 1, 0, 0)), 12.5, '5', 'Free-funds Interest']);
    ws.addRow(['Deposit', '', '', '', new Date(Date.UTC(2024, 0, 2, 0, 0)), 10000, '6', 'deposit']);
    ws.addRow(['Total', '', '', '', '', 1, '', '']);
    const buf = await wb.xlsx.writeBuffer();
    const l = emptyLedger();
    await parseXtbXlsx(new Uint8Array(buf as ArrayBuffer), l, 'CZK_12345_2024.xlsx');
    expect(l.warnings).toEqual([]);
    expect(l.trades).toHaveLength(2);
    expect(l.trades[0]).toMatchObject({ quantity: 5, price: 20, currency: 'USD', amount: 100, amountCzk: 2300, date: '2024-01-10' });
    expect(l.trades[1]).toMatchObject({ quantity: -3, price: 25, amountCzk: 1500 });
    expect(l.cash.map((c) => c.kind).sort()).toEqual(['DEPOSIT', 'DIVIDEND', 'DIVIDEND_TAX', 'INTEREST']);
    expect(l.cash.every((c) => c.currency === 'CZK')).toBe(true);
  });
});

describe('xirr', () => {
  it('finds 10 % for a one-year doubling-ish flow', () => {
    expect(xirr([{ date: '2020-01-01', amount: -1000 }, { date: '2020-12-31', amount: 1100 }])).toBeCloseTo(0.1, 2);
  });
  it('returns null without sign change', () => {
    expect(xirr([{ date: '2020-01-01', amount: 100 }, { date: '2021-01-01', amount: 100 }])).toBeNull();
  });
});
