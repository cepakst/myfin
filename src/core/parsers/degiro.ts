import { parse } from 'csv-parse/sync';
import type { CashEvent, CashKind, FeeCategory, Instrument, Ledger, Money, Trade } from '../types.js';
import { daysBetween, dmyToIso, groupBy, normaliseCurrency, parseNum } from '../util.js';

const BROKER = 'DEGIRO' as const;

function readCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  return parse(clean, { relax_column_count: true, skip_empty_lines: true }) as string[][];
}

function findCol(header: string[], ...names: (string | RegExp)[]): number {
  for (const n of names) {
    const i = header.findIndex((h) => (typeof n === 'string' ? h.trim().toLowerCase() === n.toLowerCase() : n.test(h.trim())));
    if (i >= 0) return i;
  }
  return -1;
}

const ETF_RE = /\b(UCITS|ETF|ISHARES|VANGUARD|XTRACKERS|AMUNDI|SPDR|LYXOR|INVESCO|WISDOMTREE)\b/i;

export function guessAssetType(name: string): Instrument['type'] {
  if (/CASH FUND|MONEY MARKET|PENĚŽNÍ/i.test(name)) return 'FUND';
  if (ETF_RE.test(name)) return 'ETF';
  return 'STOCK';
}

function upsertInstrument(ledger: Ledger, isin: string, name: string, currency: string | undefined, exchange: string | undefined, dateTime: string) {
  const existing = ledger.instruments.get(isin) as (Instrument & { _seen?: string }) | undefined;
  const cleanName = name.replace(/\s*-\s*NON TRADEABLE$/i, '').trim();
  if (!existing) {
    const inst: Instrument & { _seen?: string } = {
      id: isin,
      isin,
      name: cleanName || isin,
      type: guessAssetType(cleanName),
      currency: currency ?? 'EUR',
      exchange,
      country: isin.slice(0, 2),
      _seen: dateTime,
    };
    ledger.instruments.set(isin, inst);
    return;
  }
  // keep the most recent (and tradeable) name / exchange / currency
  if (!existing._seen || dateTime >= existing._seen) {
    if (cleanName && !/NON TRADEABLE/i.test(name)) existing.name = cleanName;
    if (currency) existing.currency = currency;
    if (exchange && exchange !== 'DEG') existing.exchange = exchange;
    existing._seen = dateTime;
  }
}

interface TxRow {
  /** stable id independent of the line number, so it survives splitting/merging files */
  id: string;
  date: string;
  dateTime: string;
  product: string;
  isin: string;
  exchange: string;
  quantity: number;
  price: number;
  currency: string;
  amount: number; // signed local value, normalised currency
  fees: Money[];
  orderId: string;
}

export function parseDegiroTransactions(text: string, ledger: Ledger, file = 'Transactions.csv'): void {
  const rows = readCsv(text);
  if (rows.length === 0) return;
  const h = rows[0];
  const iDate = findCol(h, 'Date', 'Datum');
  const iTime = findCol(h, 'Time', 'Čas', 'Tijd');
  const iProduct = findCol(h, 'Product', 'Produkt');
  const iIsin = findCol(h, 'ISIN');
  const iExchange = findCol(h, 'Reference exchange', 'Reference', 'Burza', 'Beurs');
  const iQty = findCol(h, 'Quantity', 'Počet', 'Aantal');
  const iPrice = findCol(h, 'Price', 'Cena', 'Koers');
  const iLocal = findCol(h, 'Local value', 'Hodnota v domácí měně', 'Lokale waarde');
  const iFee = findCol(h, /^Transaction and\/or third/i, /^Transaction costs/i, /^Transakční/i, /^Transactiekosten/i);
  const iAutoFx = findCol(h, /^AutoFX/i);
  const iOrder = findCol(h, 'Order ID', 'Order Id', 'ID objednávky');
  const iValueBase = findCol(h, /^Value (EUR|CZK|USD|GBP|CHF)$/i, /^Hodnota (EUR|CZK)$/i);
  if ([iDate, iTime, iProduct, iIsin, iQty, iPrice, iLocal, iOrder].some((i) => i < 0)) {
    throw new Error(`${file}: nerozpoznaná hlavička Degiro Transactions (${h.join(', ')})`);
  }
  const baseCurrencyMatch = iValueBase >= 0 ? /(EUR|CZK|USD|GBP|CHF)/i.exec(h[iValueBase]) : null;
  const baseCurrency = baseCurrencyMatch ? baseCurrencyMatch[1].toUpperCase() : 'EUR';
  const feeHasOwnCurrency = iFee >= 0 && !/(EUR|CZK|USD)$/i.test(h[iFee].trim());

  const txRows: TxRow[] = [];
  const seen = new Map<string, number>();
  for (let li = 1; li < rows.length; li++) {
    const r = rows[li];
    if (!r[iDate] || !r[iIsin]) continue;
    const date = dmyToIso(r[iDate]);
    const dateTime = `${date}T${(r[iTime] || '00:00').padStart(5, '0')}:00`;
    const qty = parseNum(r[iQty]);
    const rawPrice = parseNum(r[iPrice]);
    const priceCur = (r[iPrice + 1] || '').trim();
    const rawLocal = parseNum(r[iLocal]);
    const localCur = (r[iLocal + 1] || priceCur).trim();
    const local = normaliseCurrency(rawLocal, localCur);
    const price = normaliseCurrency(rawPrice, priceCur || localCur);
    const fees: Money[] = [];
    if (iFee >= 0) {
      const f = parseNum(r[iFee]);
      const fCur = feeHasOwnCurrency ? (r[iFee + 1] || baseCurrency).trim() : baseCurrency;
      if (Number.isFinite(f) && f !== 0) fees.push({ amount: Math.abs(f), currency: fCur });
    }
    if (iAutoFx >= 0) {
      const f = parseNum(r[iAutoFx]);
      if (Number.isFinite(f) && f !== 0) fees.push({ amount: Math.abs(f), currency: baseCurrency });
    }
    const orderId = (r[iOrder] || '').trim();
    const base = `DEGIRO:${dateTime}:${orderId || 'corp'}:${r[iIsin].trim()}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    txRows.push({
      id: n === 1 ? base : `${base}#${n}`,
      date,
      dateTime,
      product: r[iProduct],
      isin: r[iIsin].trim(),
      exchange: iExchange >= 0 ? r[iExchange].trim() : '',
      quantity: qty,
      price: price.amount,
      currency: local.currency,
      amount: local.amount,
      fees,
      orderId,
    });
    upsertInstrument(ledger, r[iIsin].trim(), r[iProduct], local.currency, iExchange >= 0 ? r[iExchange].trim() : undefined, dateTime);
  }
  ledger.sources.push({ broker: BROKER, file, rows: txRows.length });

  const regular = txRows.filter((t) => t.orderId);
  const corporate = txRows.filter((t) => !t.orderId);

  for (const t of regular) ledger.trades.push(toTrade(t));

  // Corporate actions: rows without order id, grouped by timestamp
  const groups = groupBy(corporate, (t) => t.dateTime);
  for (const [dateTime, rowsInGroup] of groups) {
    const date = dateTime.slice(0, 10);
    const byIsin = groupBy(rowsInGroup, (t) => t.isin);
    const negIsins: string[] = [];
    const posIsins: string[] = [];
    for (const [isin, rs] of byIsin) {
      const q = rs.reduce((s, x) => s + x.quantity, 0);
      const hasNeg = rs.some((x) => x.quantity < 0);
      const hasPos = rs.some((x) => x.quantity > 0);
      if (hasNeg && hasPos) {
        const neg = -rs.filter((x) => x.quantity < 0).reduce((s, x) => s + x.quantity, 0);
        const pos = rs.filter((x) => x.quantity > 0).reduce((s, x) => s + x.quantity, 0);
        if (Math.abs(q) < 1e-9) continue; // product / exchange change, no economic effect
        ledger.actions.push({
          kind: 'SPLIT',
          broker: BROKER,
          instrumentId: isin,
          dateTime,
          date,
          ratio: pos / neg,
          note: `Split ${neg} → ${pos} (${rs[0].product})`,
        });
        continue;
      }
      if (hasNeg) negIsins.push(isin);
      else if (hasPos) posIsins.push(isin);
    }
    if (negIsins.length === 1 && posIsins.length === 1) {
      const neg = byIsin.get(negIsins[0])!;
      const pos = byIsin.get(posIsins[0])!;
      const negQty = -neg.reduce((s, x) => s + x.quantity, 0);
      const posQty = pos.reduce((s, x) => s + x.quantity, 0);
      ledger.actions.push({
        kind: 'CONVERSION',
        broker: BROKER,
        fromId: negIsins[0],
        toId: posIsins[0],
        dateTime,
        date,
        ratio: posQty / negQty,
        note: `Výměna ${negQty}× ${neg[0].product} → ${posQty}× ${pos[0].product}`,
      });
      continue;
    }
    for (const isin of negIsins) {
      // e.g. cash take-over: disposal for cash
      for (const t of byIsin.get(isin)!) ledger.trades.push(toTrade(t));
    }
    for (const isin of posIsins) {
      for (const t of byIsin.get(isin)!) {
        if (Math.abs(t.amount) < 1e-9 || t.price === 0) {
          ledger.actions.push({
            kind: 'FREE_SHARES',
            broker: BROKER,
            instrumentId: isin,
            dateTime,
            date,
            quantity: t.quantity,
            note: `Připsání ${t.quantity}× ${t.product} (spin-off / práva) s nulovou pořizovací cenou`,
          });
        } else {
          ledger.trades.push(toTrade(t));
        }
      }
    }
    if (negIsins.length > 1 || (negIsins.length === 1 && posIsins.length > 1)) {
      ledger.warnings.push({
        source: file,
        message: `Nejednoznačná korporátní akce ${dateTime} (${[...byIsin.keys()].join(', ')}) – zpracováno jako prodej/připsání.`,
      });
    }
  }
}

function toTrade(t: TxRow): Trade {
  return {
    id: t.id,
    broker: BROKER,
    instrumentId: t.isin,
    dateTime: t.dateTime,
    date: t.date,
    quantity: t.quantity,
    price: t.price,
    currency: t.currency,
    amount: Math.abs(t.amount),
    fees: [...t.fees],
    orderId: t.orderId || undefined,
  };
}

interface Rule {
  re: RegExp;
  kind: CashKind | 'IGNORE' | 'TRANSACTION_TAX' | 'SHARE_SETTLEMENT';
  fee?: FeeCategory;
}

const ACCOUNT_RULES: Rule[] = [
  { re: /^(Dividenda|Dividend|Dividende)$/i, kind: 'DIVIDEND' },
  { re: /^(Daň z dividendy|Dividend Tax|Dividendbelasting|Dividendensteuer)$/i, kind: 'DIVIDEND_TAX' },
  { re: /(Vratka kapitálu|Capital Return|Return of Capital|Kapitaalterugbetaling)/i, kind: 'CAPITAL_RETURN' },
  { re: /(transakční da[nňń]|Transaction Tax|kolkovné|Stamp Duty|Financial Transaction Tax|Taxe sur les transactions)/i, kind: 'TRANSACTION_TAX' },
  { re: /(DEGIRO Transaction and\/or third party fees|Transakční poplatk|Transaction fee|Transactiekosten)/i, kind: 'IGNORE' },
  { re: /(poplatek za Obchodování na zahraničních burzách|Exchange Connection Fee|connection fee|Aansluitingskosten)/i, kind: 'FEE', fee: 'EXCHANGE_CONNECTION' },
  { re: /(ADR\/GDR Pass-Through)/i, kind: 'FEE', fee: 'ADR' },
  { re: /(Flatex Interest Income|^Flatex Interest$|^Úrok$|^Interest$|^Rente$|Debit interest|Úrok z)/i, kind: 'INTEREST' },
  { re: /^(Vklad|flatex Deposit|Deposit|iDEAL Deposit|SOFORT Deposit|Storting|Reservation iDEAL)/i, kind: 'DEPOSIT' },
  { re: /^(Výběr|Withdrawal|flatex Withdrawal|Terugstorting|Processed Flatex Withdrawal)/i, kind: 'WITHDRAWAL' },
  { re: /^(Náklady akcie|Cash in lieu|Fractional share|Fractie)/i, kind: 'CORPORATE_CASH' },
  // cash paid for shares removed in a take-over; the removal itself is a sale at price 0 in Transactions
  { re: /^(Korporátní akce hotovostní vypořádání akci|Corporate Action Cash Settlement Stock)/i, kind: 'SHARE_SETTLEMENT' },
  { re: /Změna ceny Peněžního Fondu|Money Market fund price change|Geldmarktfonds Preisänderung/i, kind: 'CASH_FUND' },
  {
    re: /^(FX vyučtování|FX Credit|FX Debit|Valuta|Degiro Cash Sweep|Transfer (to|from) your Cash Account|Konverze Peněžního Fondu|Money Market fund conversion|Nákup |Prodej |Buy |Sell |Delisting: |Take over|Merger|Spin off|Změna produktu|Product change|ÚPRAVA SPLITU|Stock split|Split|Změna ISIN|ISIN change|Rights issue|Převod)/i,
    kind: 'IGNORE',
  },
  { re: /^[\d\s\u00a0.,]+(EUR|CZK|USD)$/i, kind: 'IGNORE' },
];

/** The cash for a take-over may be booked some days after the shares are removed */
const SETTLEMENT_MAX_DAYS = 30;

interface ShareSettlement {
  isin: string;
  /** Booking date */
  date: string;
  /** Date of the corporate action; equals the trade date of the share removal */
  valueDate: string;
  money: Money;
  event: CashEvent;
}

/**
 * Cash take-over: Degiro removes the shares as a sale at price 0 and pays the cash in a separate account row.
 * The cash is the sale price of those shares, so it becomes the proceeds of the zero-price sale (several
 * sale rows of one day share it by quantity). Like any other sale it is taxed (§10) in the year of the trade
 * date; a payment booked in another year is reported. Returns the net settlements without a matching sale.
 */
function applyShareSettlements(ledger: Ledger, settlements: ShareSettlement[], file: string): ShareSettlement[] {
  const removals = ledger.trades.filter((t) => t.broker === BROKER && !t.orderId && t.quantity < 0 && t.amount === 0);
  const unmatched: ShareSettlement[] = [];
  const matched = new Map<string, { sales: Trade[]; items: ShareSettlement[] }>();
  for (const s of settlements) {
    const distance = (t: Trade) => Math.abs(daysBetween(t.date, s.valueDate));
    const nearest = removals
      .filter((t) => t.instrumentId === s.isin && distance(t) <= SETTLEMENT_MAX_DAYS)
      .sort((a, b) => distance(a) - distance(b))[0];
    if (!nearest) {
      unmatched.push(s);
      continue;
    }
    const key = `${s.isin}|${nearest.date}`;
    const m = matched.get(key) ?? { sales: removals.filter((t) => t.instrumentId === s.isin && t.date === nearest.date), items: [] };
    m.items.push(s);
    matched.set(key, m);
  }
  for (const { sales, items } of matched.values()) {
    // a trade has a single currency (its own if the cash came in it); corrections and instalments in it are netted
    const currency = (items.find((s) => s.money.currency === sales[0].currency) ?? items[0]).money.currency;
    const same = items.filter((s) => s.money.currency === currency);
    const total = same.reduce((sum, s) => sum + s.money.amount, 0);
    unmatched.push(...items.filter((s) => s.money.currency !== currency));
    if (Math.abs(total) < 0.005) continue; // fully reversed
    if (total < 0) {
      unmatched.push(...same);
      continue;
    }
    const price = total / -sales.reduce((sum, t) => sum + t.quantity, 0);
    for (const t of sales) {
      t.price = price;
      t.amount = price * -t.quantity;
      t.currency = currency;
    }
    const otherYear = same.find((s) => s.date.slice(0, 4) !== sales[0].date.slice(0, 4));
    if (otherYear) {
      ledger.warnings.push({
        source: file,
        message: `Hotovostní vypořádání akcií ${ledger.instruments.get(otherYear.isin)?.name ?? otherYear.isin}: odpis akcií ${sales[0].date}, výplata ${otherYear.date} – příjem je zařazen do roku odpisu, ověřte zdaňovací období.`,
      });
    }
  }
  // net reversals: only positive corporate cash is taxed, so a reversed payment must not stay as income
  const net = new Map<string, ShareSettlement>();
  for (const s of unmatched) {
    const key = `${s.isin}|${s.valueDate}|${s.money.currency}`;
    const amount = (net.get(key)?.event.amount ?? 0) + s.event.amount;
    net.set(key, { ...s, event: { ...s.event, amount } });
  }
  return [...net.values()].filter((s) => Math.abs(s.event.amount) >= 0.005);
}

export function parseDegiroAccount(text: string, ledger: Ledger, file = 'Account.csv'): void {
  const rows = readCsv(text);
  if (rows.length === 0) return;
  const h = rows[0];
  const iDate = findCol(h, 'Date', 'Datum');
  const iTime = findCol(h, 'Time', 'Čas', 'Tijd');
  const iValueDate = findCol(h, 'Value date', 'Datum valuty', 'Valutadatum');
  const iProduct = findCol(h, 'Product', 'Produkt');
  const iIsin = findCol(h, 'ISIN');
  const iDesc = findCol(h, 'Description', 'Popis', 'Omschrijving');
  const iChange = findCol(h, 'Change', 'Změna', 'Mutatie');
  const iOrder = findCol(h, 'Order Id', 'Order ID', 'ID objednávky');
  if ([iDate, iDesc, iChange, iIsin].some((i) => i < 0)) {
    throw new Error(`${file}: nerozpoznaná hlavička Degiro Account (${h.join(', ')})`);
  }

  type Raw = CashEvent & { orderId?: string };
  const raw: Raw[] = [];
  const txTaxes: { isin: string; date: string; orderId?: string; fee: Money; desc: string }[] = [];
  const settlements: ShareSettlement[] = [];
  let count = 0;
  const seen = new Map<string, number>();
  for (let li = 1; li < rows.length; li++) {
    const r = rows[li];
    if (!r[iDate]) continue;
    count++;
    const desc = (r[iDesc] || '').trim();
    const rule = ACCOUNT_RULES.find((x) => x.re.test(desc));
    if (!rule) {
      ledger.warnings.push({ source: file, message: `Neznámý typ pohybu ${r[iDate]} ${iTime >= 0 ? r[iTime] : ''}: "${desc}"` });
      continue;
    }
    if (rule.kind === 'IGNORE') continue;
    const cur = (r[iChange] || '').trim();
    const amt = parseNum(r[iChange + 1]);
    if (!cur || !Number.isFinite(amt) || amt === 0) continue;
    const date = dmyToIso(r[iDate]);
    const valueDate = iValueDate >= 0 && r[iValueDate] ? dmyToIso(r[iValueDate]) : date;
    const dateTime = `${date}T${(r[iTime] || '00:00').padStart(5, '0')}:00`;
    const isin = (r[iIsin] || '').trim() || undefined;
    const money = normaliseCurrency(amt, cur);
    if (isin) upsertInstrument(ledger, isin, r[iProduct] || isin, undefined, undefined, '0000');
    if (rule.kind === 'TRANSACTION_TAX') {
      txTaxes.push({ isin: isin ?? '', date, orderId: iOrder >= 0 ? (r[iOrder] || '').trim() || undefined : undefined, fee: { amount: -money.amount, currency: money.currency }, desc });
      continue;
    }
    const base = `DEGIRO:A:${dateTime}:${isin ?? ''}:${rule.kind}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const event: Raw = {
      id: n === 1 ? base : `${base}#${n}`,
      broker: BROKER,
      kind: rule.kind === 'SHARE_SETTLEMENT' ? 'CORPORATE_CASH' : rule.kind,
      dateTime,
      date: rule.kind === 'DIVIDEND' || rule.kind === 'DIVIDEND_TAX' || rule.kind === 'CAPITAL_RETURN' ? valueDate : date,
      amount: money.amount,
      currency: money.currency,
      instrumentId: isin,
      description: desc,
      feeCategory: rule.fee,
    };
    if (rule.kind === 'SHARE_SETTLEMENT' && isin) settlements.push({ isin, date, valueDate, money, event });
    else {
      raw.push(event);
      if (rule.kind === 'SHARE_SETTLEMENT')
        ledger.warnings.push({ source: file, message: `Hotovostní vypořádání akcií ${date} bez ISIN: nelze přiřadit k odpisu akcií a není v daňovém výpočtu.` });
    }
  }
  ledger.sources.push({ broker: BROKER, file, rows: count });

  for (const s of applyShareSettlements(ledger, settlements, file)) {
    raw.push(s.event);
    ledger.warnings.push({
      source: file,
      message: `Hotovostní vypořádání akcií ${s.date} (${ledger.instruments.get(s.isin)?.name ?? s.isin}): nelze přiřadit k odpisu akcií – započteno jako samostatný peněžní pohyb bez nabývací ceny.`,
    });
  }

  // Attach transaction taxes / stamp duties to the matching trade (as acquisition / disposal cost)
  const byOrder = new Map<string, Trade>();
  for (const t of ledger.trades) if (t.broker === BROKER && t.orderId) byOrder.set(t.orderId, t);
  for (const tt of txTaxes) {
    let trade = tt.orderId ? byOrder.get(tt.orderId) : undefined;
    if (!trade) {
      trade = ledger.trades.find((t) => t.broker === BROKER && t.instrumentId === tt.isin && t.date === tt.date);
    }
    if (trade) trade.fees.push(tt.fee);
    else
      raw.push({
        id: `DEGIRO:TT:${tt.isin}:${tt.date}`,
        broker: BROKER,
        kind: 'FEE',
        dateTime: `${tt.date}T00:00:00`,
        date: tt.date,
        amount: -tt.fee.amount,
        currency: tt.fee.currency,
        instrumentId: tt.isin || undefined,
        description: tt.desc,
        feeCategory: 'OTHER',
      });
  }

  // Net dividend corrections / reversals by (kind, isin, value date, currency)
  const nettable = new Set<CashKind>(['DIVIDEND', 'DIVIDEND_TAX', 'CAPITAL_RETURN']);
  const keep: CashEvent[] = [];
  const net = new Map<string, Raw>();
  for (const e of raw) {
    if (!nettable.has(e.kind)) {
      keep.push(e);
      continue;
    }
    const key = `${e.kind}|${e.instrumentId}|${e.date}|${e.currency}`;
    const ex = net.get(key);
    if (ex) {
      ex.amount += e.amount;
      if (e.dateTime > ex.dateTime) ex.dateTime = e.dateTime;
    } else net.set(key, { ...e });
  }
  for (const e of net.values()) if (Math.abs(e.amount) > 0.004) keep.push(e);
  ledger.cash.push(...keep);
}
