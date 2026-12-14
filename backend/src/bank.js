const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');
const { parseStatement } = require('./bankparse');
const { categoryKeys, NOT_COSTS } = require('./costs');

// IBAN-controle (ISO 13616, mod 97): de eerste vier tekens naar achteren, letters worden getallen (A = 10 ... Z = 35), en de rest na delen
// door 97 moet 1 zijn. Dit is de opvolger van de elfproef voor de oude Nederlandse rekeningnummers.
// Woorden uit een omschrijving om regels te vergelijken: kleine letters, 3+ letters, zonder maanden en losse getallen.
const MONTH_WORDS = new Set(['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december', 'jan', 'feb', 'mrt', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'okt', 'nov', 'dec']);
const descWords = (d) => [...new Set(String(d || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z]+/).filter((w) => w.length >= 3 && !MONTH_WORDS.has(w)))];
const isIbanLike = (v) => /^[A-Z]{2}\d{2}/.test(v);
function ibanOk(iban) {
  const s = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of s) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

// Module Financieel plus, deel 3: bankrekeningen en afschriften importeren (alleen de beheerder, net als kosten).
// - Een rekening is 'zakelijk' (alleen voor de opvang: elke regel telt mee) of 'gemengd' (ook privé: na het importeren staat elke regel
//   uit en zet de gastouder aan wat bij de opvang hoort).
// - Afgeschreven regels die meetellen, tellen in het jaaroverzicht als kosten, tenzij ze gekoppeld zijn aan een handmatige kostenpost:
//   dan telt alleen die (niets dubbel). Bijgeschreven regels staan erbij, maar de opbrengst komt uit de uren.
// - Opslag in de instellingentabel: rekening bank:<id>, regel btx:<id>. Het id van een regel is een hash van rekening, datum, bedrag,
//   tegenpartij, omschrijving en volgnummer, zodat hetzelfde afschrift nog eens importeren niets dubbel toevoegt.
const KINDS = ['zakelijk', 'gemengd'];
const ID = /^[a-z0-9]{6,20}$/;
const TXID = /^[a-f0-9]{16}$/;
const MAX_TEXT = 5 * 1024 * 1024, MAX_ROWS = 5000;
const bad = (msg) => new HttpError(400, msg);
const guard = (user, write) => { perm.requireModule(user, 'financieel'); perm.require(user, write ? 'costs:write' : 'costs:read'); };
const clean = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '');

function parseAccount(b = {}) {
  const name = clean(b.name);
  if (!name) throw bad('Geef de rekening een naam.');
  if (name.length > 60) throw bad('De naam is te lang (hoogstens 60 tekens).');
  if (!KINDS.includes(b.kind)) throw bad('Kies of de rekening zakelijk of gemengd is.');
  const iban = clean(b.iban).replace(/\s/g, '').toUpperCase() || null;
  // Een IBAN (begint met landcode en twee cijfers) wordt gecontroleerd; een ander rekeningnummer (zoals van een spaarrekening, die in
  // de export van de bank vaak zonder IBAN staat) mag ook, zonder controle.
  if (iban && isIbanLike(iban)) {
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(iban)) throw bad('Dit is geen geldig IBAN.');
    if (iban.startsWith('NL') && iban.length !== 18) throw bad('Een Nederlands IBAN heeft 18 tekens (zoals NL12 BANK 0123 4567 89).');
    if (!ibanOk(iban)) throw bad('Dit IBAN klopt niet: het controlegetal past niet. Controleer de cijfers.');
  } else if (iban && !/^[0-9.-]{3,34}$/.test(iban)) throw bad('Vul een IBAN in (zoals NL12 BANK 0123 4567 89) of een rekeningnummer van alleen cijfers.');
  return { name, kind: b.kind, iban };
}
const accountOf = async (repo, id) => {
  const a = typeof id === 'string' && ID.test(id) ? await repo.getBankAccount(id) : null;
  if (!a) throw new HttpError(404, 'Rekening niet gevonden.');
  return a;
};

async function listBankAccounts({ user, repo }) {
  guard(user, false);
  const [accounts, txs] = await Promise.all([repo.listBankAccounts(), repo.listBankTx()]);
  const count = (id) => txs.filter((t) => t.accountId === id).length;
  return { status: 200, jsonBody: { accounts: accounts.sort((a, b) => a.name.localeCompare(b.name, 'nl')).map((a) => ({ ...a, transactions: count(a.id) })), kinds: KINDS } };
}
async function createBankAccount({ user, repo, body, now = new Date() }) {
  guard(user, true);
  const a = { id: crypto.randomBytes(8).toString('hex'), ...parseAccount(body), at: now.toISOString() };
  await repo.saveBankAccount(a);
  return { status: 201, jsonBody: a };
}
async function updateBankAccount({ user, repo, params, body }) {
  guard(user, true);
  const next = { ...(await accountOf(repo, params.id)), ...parseAccount(body) };
  await repo.saveBankAccount(next);
  return { status: 200, jsonBody: next };
}
// Verwijdert de rekening met al haar geïmporteerde regels (handmatige kosten blijven).
async function deleteBankAccount({ user, repo, params }) {
  guard(user, true);
  if (typeof params.id !== 'string' || !ID.test(params.id)) throw new HttpError(404, 'Rekening niet gevonden.');
  const txs = (await repo.listBankTx()).filter((t) => t.accountId === params.id);
  await repo.deleteBankTxs(txs.map((t) => t.id));
  await repo.deleteBankAccount(params.id);
  return { status: 204 };
}

// POST /api/bank/import { accountId, content } — content is de tekst van het bestand (CSV of CAMT.053).
async function importBank({ user, repo, body, now = new Date() }) {
  guard(user, true);
  const b = body || {};
  const account = await accountOf(repo, b.accountId);
  if (typeof b.content !== 'string' || !b.content.trim()) throw bad('Kies een bestand.');
  if (b.content.length > MAX_TEXT) throw bad('Het bestand is te groot (hoogstens 5 MB). Exporteer een kortere periode.');
  let rows;
  try { rows = parseStatement(b.content); } catch (e) { throw bad(e.message); }
  if (!rows.length) throw bad('In dit bestand staan geen regels die te lezen zijn.');
  // Staan er meer rekeningen in het bestand, dan alleen die van deze rekening; is het een andere rekening, dan weigeren.
  if (account.iban && isIbanLike(account.iban) && rows.some((r) => r.ownIban)) {
    const mine = rows.filter((r) => r.ownIban.toUpperCase() === account.iban);
    if (!mine.length) throw bad(`Dit afschrift is niet van ${account.name} (${account.iban}).`);
    rows = mine;
  }
  if (rows.length > MAX_ROWS) throw bad(`Te veel regels (${rows.length}; hoogstens ${MAX_ROWS}). Exporteer een kortere periode.`);
  const all = await repo.listBankTx();
  const existing = new Set(all.map((t) => t.id));
  // Leren van eerdere afschrijvingen met dezelfde tegenrekening (of zonder IBAN dezelfde naam): telt mee aan/uit en de soort kosten.
  // Naar dezelfde rekening kan verschillend geld gaan (bijvoorbeeld het 'loon' als privé-opname en een vergoeding voor thuiswerk als kosten),
  // dus de regel met de meest gelijkende omschrijving gaat voor (woorden; maanden, jaartallen en getallen tellen niet); zonder
  // gelijke woorden de laatste regel zonder eigen woorden, en anders de laatste. Overboekingen naar een eigen rekening die in de app
  // staat, tellen nooit mee (geen kosten).
  const ownIbans = new Set((await repo.listBankAccounts()).map((a) => String(a.iban || '').toUpperCase().replace(/\s+/g, '')).filter(Boolean));
  const partyKey = (t) => (t.counterIban ? `iban:${String(t.counterIban).toUpperCase().replace(/\s+/g, '')}` : t.counterparty ? `naam:${String(t.counterparty).toLowerCase().trim()}` : null);
  const learned = new Map();   // partij -> eerdere regels (oud naar nieuw)
  for (const t of [...all].filter((x) => x.amount < 0).sort((x, y) => x.date.localeCompare(y.date) || String(x.at).localeCompare(String(y.at)))) {
    const k = partyKey(t);
    if (k) learned.set(k, [...(learned.get(k) || []), { include: t.include, category: t.category, noBon: !!t.noBon, words: descWords(t.description) }]);
  }
  const bestMatch = (list, words) => {
    let best = null, score = 0;
    for (const l of list) { const n = l.words.filter((w) => words.includes(w)).length; if (n >= score && n > 0) { best = l; score = n; } }
    if (best) return best;
    const plain = list.filter((l) => !l.words.length);
    return (words.length ? null : plain[plain.length - 1]) || list[list.length - 1];
  };
  // Bonnen die al zijn ingevoerd (een handmatige kostenpost, vaak met een foto van de bon): een nieuwe afschrijving met precies hetzelfde
  // bedrag, 3 dagen vóór tot 14 dagen na de datum van de bon, wordt er vanzelf aan gekoppeld (de dichtstbijzijnde datum gaat voor).
  const taken = new Set(all.map((t) => t.costId).filter(Boolean));
  const openCosts = (await repo.listCosts()).filter((c) => !taken.has(c.id) && !c.privatePaid);   // voorgeschoten kosten horen niet bij een eigen afschrijving
  const dayDiff = (a, b2) => Math.round((Date.parse(a) - Date.parse(b2)) / 86400000);
  const matchCost = (tx) => {
    let best = null;
    for (const c of openCosts) {
      if (taken.has(c.id) || Math.abs(c.amount + tx.amount) > 0.005) continue;
      const d = dayDiff(tx.date, c.date);
      if (d < -3 || d > 14) continue;
      const score = Math.abs(d) + (d < 0 ? 0.5 : 0);   // bij gelijke afstand gaat een bon van vóór de afschrijving voor
      if (!best || score < best.score) best = { c, score };
    }
    return best && best.c;
  };
  let matched = 0;
  const seen = new Map(), add = [];
  for (const r of rows) {
    const key = [account.id, r.date, r.amount.toFixed(2), r.counterparty, r.description].join('|');
    const n = (seen.get(key) || 0) + 1; seen.set(key, n);
    const id = crypto.createHash('sha256').update(`${key}|${n}`).digest('hex').slice(0, 16);
    if (existing.has(id)) continue;
    const tx = { id, accountId: account.id, date: r.date, amount: r.amount, counterparty: r.counterparty, counterIban: r.counterIban || null, description: r.description,
      include: account.kind === 'zakelijk', category: r.amount < 0 ? 'overig' : null, costId: null, at: now.toISOString() };
    if (r.amount < 0) {
      const list = learned.get(partyKey(tx));
      const l = list && bestMatch(list, descWords(tx.description));
      if (l) { tx.include = !!l.include; if (l.category) tx.category = l.category; if (l.noBon) tx.noBon = true; }
      if (tx.counterIban && ownIbans.has(String(tx.counterIban).toUpperCase().replace(/\s+/g, ''))) tx.include = false;
      const c = !NOT_COSTS.includes(tx.category) && matchCost(tx);
      if (c) { tx.costId = c.id; tx.category = c.category; tx.include = true; taken.add(c.id); matched += 1; }
    }
    add.push(tx);
  }
  await repo.saveBankTxs(add);
  const dates = rows.map((r) => r.date).sort();
  return { status: 200, jsonBody: { added: add.length, skipped: rows.length - add.length, matched, from: dates[0], to: dates[dates.length - 1] } };
}

// GET /api/bank/transactions?year=JJJJ
async function listBankTransactions({ user, repo, query }) {
  guard(user, false);
  const year = query && query.year;
  if (year !== undefined && !/^\d{4}$/.test(String(year))) throw bad('Geef een jaar op als JJJJ.');
  const list = (await repo.listBankTx()).filter((t) => !year || t.date.startsWith(`${year}-`)).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return { status: 200, jsonBody: { transactions: list } };
}
// PUT /api/bank/transactions/{id} { include?, category?, costId?, noBon? } — alleen wat meegegeven is verandert.
async function updateBankTransaction({ user, repo, params, body }) {
  guard(user, true);
  const t = typeof params.id === 'string' && TXID.test(params.id) ? await repo.getBankTx(params.id) : null;
  if (!t) throw new HttpError(404, 'Regel niet gevonden.');
  const b = body || {}, next = { ...t };
  if (b.include !== undefined) { if (typeof b.include !== 'boolean') throw bad('Ongeldige keuze.'); next.include = b.include; }
  // noBon: voor deze afschrijving is geen bon nodig (bijvoorbeeld bankkosten of een abonnement met een factuur per mail); wordt per tegenrekening geleerd.
  // settles: welke privé betaalde kostenposten deze overboeking (soort verrekening) terugbetaalt. Elke kostenpost hoogstens één keer, en
  // samen niet meer dan het bedrag van de regel.
  if (b.settles !== undefined) {
    if (t.amount >= 0) throw bad('Alleen een afgeschreven regel kan voorgeschoten kosten terugbetalen.');
    if (!Array.isArray(b.settles) || b.settles.length > 100 || b.settles.some((x) => typeof x !== 'string' || !ID.test(x))) throw bad('Ongeldige keuze.');
    const ids = [...new Set(b.settles)];
    if (ids.length) {
      if (t.costId) throw bad('Deze regel hoort bij een kostenpost; haal die koppeling eerst weg.');
      const costs = new Map((await repo.listCosts()).map((c) => [c.id, c]));
      const others = new Set((await repo.listBankTx()).filter((x) => x.id !== t.id).flatMap((x) => x.settles || []));
      for (const id of ids) {
        const c = costs.get(id);
        if (!c || !c.privatePaid) throw bad('Kies alleen kosten die privé betaald zijn.');
        if (others.has(id)) throw bad(`"${c.description}" is al met een andere overboeking verrekend.`);
      }
      const sum = ids.reduce((x, id) => x + costs.get(id).amount, 0);
      if (sum > -t.amount + 0.005) throw bad(`De gekozen bonnen (€ ${sum.toFixed(2).replace('.', ',')}) zijn samen meer dan de overboeking (€ ${(-t.amount).toFixed(2).replace('.', ',')}).`);
      next.category = 'verrekening';
    }
    next.settles = ids;
  }
  if (b.noBon !== undefined) {
    if (typeof b.noBon !== 'boolean') throw bad('Ongeldige keuze.');
    if (t.amount >= 0) throw bad('Alleen een afgeschreven regel heeft een bon.');
    next.noBon = b.noBon;
  }
  if (b.category !== undefined) {
    if (t.amount >= 0) throw bad('Alleen afgeschreven regels hebben een soort kosten.');
    // 'prive': privé-opname (geld naar de gastouder zelf, haar 'loon'); telt niet als kosten maar staat apart in het jaaroverzicht.
    // 'verrekening': terugbetaling van voorgeschoten kosten (privé betaalde bonnen, zie settles); ook geen kosten.
    if (!NOT_COSTS.includes(b.category) && (typeof b.category !== 'string' || !(await categoryKeys(repo)).includes(b.category))) throw bad('Kies een soort kosten.');
    if (b.category === 'prive' && t.costId) throw bad('Een privé-opname kan niet bij een kostenpost horen. Haal eerst de kostenpost weg.');
    if (b.category === 'verrekening' && t.costId) throw bad('Een verrekening kan niet bij een kostenpost horen. Haal eerst de kostenpost weg.');
    next.category = b.category;
    if (b.category !== 'verrekening' && next.settles && next.settles.length) next.settles = [];   // geen verrekening meer: de bonnen staan weer open
  }
  if (b.costId !== undefined) {
    if (b.costId === null || b.costId === '') next.costId = null;
    else {
      if (t.amount >= 0) throw bad('Alleen een afgeschreven regel kan bij een kostenpost horen.');
      if (NOT_COSTS.includes(next.category || t.category)) throw bad('Een privé-opname of verrekening kan niet bij een kostenpost horen.');
      const cost = typeof b.costId === 'string' && ID.test(b.costId) ? await repo.getCost(b.costId) : null;
      if (!cost) throw bad('Kies een kostenpost uit de lijst.');
      if ((await repo.listBankTx()).some((x) => x.costId === b.costId && x.id !== t.id)) throw bad('Deze kostenpost hoort al bij een andere bankregel.');
      if (cost.privatePaid) throw bad('Deze kosten zijn privé betaald. Kies bij de terugbetaling de soort Verrekening en vink daar de bon aan.');
      next.costId = b.costId; next.category = cost.category;   // de soort komt van de kostenpost
    }
  }
  // Bijgeschreven regels: verdelen over kinderen en maanden (uitbetaling van het bureau, ook deelbetalingen en één betaling voor meer kinderen),
  // of aanmerken als 'geen betaling voor de opvang'.
  if (b.allocations !== undefined) {
    if (t.amount <= 0) throw bad('Alleen een bijgeschreven regel kan bij kinderen en maanden horen.');
    if (!Array.isArray(b.allocations) || b.allocations.length > 30) throw bad('Ongeldige verdeling.');
    const kids = new Set((await repo.listChildren()).map((c) => c.id)), seen = new Set();
    const list = b.allocations.map((x) => {
      const amount = typeof x?.amount === 'string' ? Number(x.amount.replace(',', '.')) : x?.amount;
      if (!x || typeof x.childId !== 'string' || !kids.has(x.childId)) throw bad('Kies een kind uit de lijst.');
      if (typeof x.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(x.month)) throw bad('Kies een maand.');
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) throw bad('Geef per kind en maand een bedrag op van meer dan € 0.');
      const key = `${x.childId}|${x.month}`;
      if (seen.has(key)) throw bad('Elk kind en elke maand mag maar één keer in de verdeling staan.');
      seen.add(key);
      return { childId: x.childId, month: x.month, amount: Math.round(amount * 100) / 100 };
    });
    const sum = list.reduce((s2, x) => s2 + x.amount, 0);
    if (sum > t.amount + 0.005) throw bad(`De verdeling (€ ${sum.toFixed(2).replace('.', ',')}) is meer dan het bedrag van de regel (€ ${t.amount.toFixed(2).replace('.', ',')}).`);
    next.allocations = list;
    if (list.length) next.ignore = false;
  }
  if (b.ignore !== undefined) {
    if (typeof b.ignore !== 'boolean') throw bad('Ongeldige keuze.');
    if (t.amount <= 0) throw bad('Alleen een bijgeschreven regel kan je overslaan.');
    next.ignore = b.ignore;
    if (b.ignore) next.allocations = [];
  }
  await repo.saveBankTxs([next]);
  return { status: 200, jsonBody: next };
}
async function deleteBankTransaction({ user, repo, params }) {
  guard(user, true);
  if (typeof params.id !== 'string' || !TXID.test(params.id)) throw new HttpError(404, 'Regel niet gevonden.');
  await repo.deleteBankTxs([params.id]);
  return { status: 204 };
}

module.exports = { ibanOk, listBankAccounts, createBankAccount, updateBankAccount, deleteBankAccount, importBank, listBankTransactions, updateBankTransaction, deleteBankTransaction };
