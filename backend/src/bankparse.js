// Bankafschriften inlezen: CSV (zoals de Nederlandse banken die exporteren, met ; , of tab) en CAMT.053 (XML, de standaard die bijna
// elke bank aanbiedt). De kolommen van een CSV worden herkend aan de kopregel; regels vóór de kopregel (zoals 'KNAB EXPORT') worden
// overgeslagen. Uitkomst per regel: { date: 'JJJJ-MM-DD', amount (negatief = af), counterparty, counterIban, description, ownIban }.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Mogelijke kolomnamen, genormaliseerd (kleine letters, alleen letters en cijfers), in volgorde van voorkeur.
const COLS = {
  date: ['transactiedatum', 'datum', 'boekdatum', 'date', 'boekingsdatum', 'rentedatum', 'valutadatum'],
  amount: ['bedrag', 'bedrageur', 'transactiebedrag', 'amount', 'bedraginvaluta'],
  sign: ['creditdebet', 'afbij', 'debetcredit', 'bijaf', 'cd', 'debitcredit'],
  counterparty: ['tegenrekeninghouder', 'naamtegenpartij', 'naamomschrijving', 'tegenpartij', 'naam', 'counterparty', 'naambegunstigdebetaler'],
  counterIban: ['tegenrekeningnummer', 'tegenrekening', 'tegenrekeningibanbban', 'tegenrekeningiban', 'tegenrekeninggiro'],
  description: ['omschrijving', 'mededelingen', 'omschrijving1', 'description', 'beschrijving', 'betalingskenmerk'],
  description2: ['omschrijving2'],
  description3: ['omschrijving3'],
  ownIban: ['rekeningnummer', 'rekening', 'ibanbban', 'iban', 'rekeningiban'],
};

function splitCsv(text, delim) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function parseDate(s) {
  const t = String(s || '').trim();
  let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(t))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t))) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}
// '1.234,56', '1234.56', '-12,50', '+12,50', '€ 12,50'
function parseAmount(s) {
  let t = String(s || '').replace(/[€\s]/g, '').replace(/^EUR/i, '');
  if (!t) return null;
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
// Knab schrijft voluit 'Afschrijvingen' en 'Bijschrijvingen'; andere banken D/C, Af/Bij of Debet/Credit.
const isDebit = (v) => /^(d|db|debet|debit|af|dbit|-|afschrijving(en)?)$/i.test(String(v || '').trim());

function parseCsv(text) {
  const first = text.split(/\r?\n/).slice(0, 10).join('\n');
  const delim = [';', '\t', ','].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = splitCsv(text, delim);
  // kopregel: de eerste regel waarin een datum- en een bedragkolom te herkennen zijn
  const find = (hdr, key) => { const h = hdr.map(norm); for (const name of COLS[key]) { const i = h.indexOf(name); if (i >= 0) return i; } return -1; };
  let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const c = Object.fromEntries(Object.keys(COLS).map((k) => [k, find(rows[i], k)]));
    if (c.date >= 0 && c.amount >= 0) { hi = i; col = c; break; }
  }
  if (hi < 0) throw new Error('In dit bestand staan geen kolommen voor datum en bedrag. Exporteer als CSV of CAMT.053.');
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const get = (k) => (col[k] >= 0 ? String(r[col[k]] ?? '').trim() : '');
    const date = parseDate(get('date'));
    let amount = parseAmount(get('amount'));
    if (!date || amount === null) continue;
    if (col.sign >= 0 && amount > 0 && isDebit(get('sign'))) amount = -amount;
    out.push({ date, amount, counterparty: get('counterparty'), counterIban: get('counterIban'), description: [get('description'), get('description2'), get('description3')].filter(Boolean).join(' '), ownIban: get('ownIban') });
  }
  return out;
}

const unxml = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
const tag = (xml, path) => { let cur = xml; for (const t of path) { const m = new RegExp(`<(?:\\w+:)?${t}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${t}>`).exec(cur); if (!m) return ''; cur = m[1]; } return unxml(cur); };
function parseCamt(text) {
  const out = [];
  for (const stmt of text.split(/<(?:\w+:)?Stmt\b/).slice(1)) {
    const ownIban = tag(stmt, ['Acct', 'Id', 'IBAN']);
    for (const e of stmt.split(/<(?:\w+:)?Ntry\b/).slice(1)) {
      const date = parseDate(tag(e, ['BookgDt', 'Dt']) || tag(e, ['ValDt', 'Dt']) || tag(e, ['BookgDt', 'DtTm']));
      const amt = Number(tag(e, ['Amt']));
      if (!date || !Number.isFinite(amt)) continue;
      const debit = tag(e, ['CdtDbtInd']) === 'DBIT';
      const party = debit ? 'Cdtr' : 'Dbtr';
      const ustrd = [...e.matchAll(/<(?:\w+:)?Ustrd>([\s\S]*?)<\/(?:\w+:)?Ustrd>/g)].map((m) => unxml(m[1])).join(' ');
      out.push({ date, amount: Math.round((debit ? -amt : amt) * 100) / 100, counterparty: tag(e, ['RltdPties', party, 'Nm']) || tag(e, ['RltdPties', party, 'Pty', 'Nm']),
        counterIban: tag(e, ['RltdPties', `${party}Acct`, 'Id', 'IBAN']), description: ustrd || tag(e, ['AddtlNtryInf']), ownIban });
    }
  }
  return out;
}

function parseStatement(text) {
  const t = String(text || '').replace(/^﻿/, '');
  const rows = /<(?:\w+:)?BkToCstmrStmt\b/.test(t) ? parseCamt(t) : parseCsv(t);
  return rows.map((r) => ({ ...r, counterparty: r.counterparty.slice(0, 200), counterIban: r.counterIban.replace(/\s/g, '').slice(0, 40), description: r.description.replace(/\s+/g, ' ').slice(0, 500), ownIban: r.ownIban.replace(/\s/g, '').slice(0, 40) }));
}

module.exports = { parseStatement, parseAmount, parseDate };
