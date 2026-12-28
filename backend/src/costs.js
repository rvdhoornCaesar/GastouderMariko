const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');

// Module Financieel plus, deel 1: kosten bijhouden voor het jaaroverzicht (opbrengst min kosten, als hulp bij de aangifte; geen belastingadvies).
// Alleen als de module 'financieel' aanstaat en alleen voor de beheerder (costs:read / costs:write): het gaat om de eigen financiën van de
// gastouder. Elke kostenpost is één rij in de instellingentabel (RowKey cost:<id>), zodat back-up, herstel per administratie en export hem
// meenemen. Optioneel hoort er een document (bon of factuur) uit de module Documenten bij.
// vergoeding: vergoeding aan privé voor kosten van de opvang die privé zijn betaald (thuiswerk of werkruimte, telefoon, internet).
const CATEGORIES = ['speelgoed', 'eten', 'uitjes', 'inrichting', 'opleiding', 'verzekering', 'communicatie', 'vergoeding', 'vervoer', 'cadeaus', 'bankkosten', 'website', 'overig'];
// Namen van de standaardsoorten. De gastouder kan ze een andere naam geven of verbergen, en eigen soorten toevoegen (rij costcats, zie
// listCostCategories). vergoeding en overig hebben een eigen betekenis in de app en kunnen niet verborgen worden.
const LABELS = { speelgoed: 'Speelgoed en materiaal', eten: 'Eten en drinken', uitjes: 'Uitjes', inrichting: 'Inrichting en veiligheid', opleiding: 'Opleiding en certificaten',
  verzekering: 'Verzekeringen', communicatie: 'Telefoon en internet', vergoeding: 'Vergoeding privé-kosten (thuiswerk, telefoon, internet)', vervoer: 'Vervoer',
  cadeaus: 'Cadeautjes', bankkosten: 'Bankkosten', website: 'Website en software', overig: 'Overig' };
const FIXED = ['vergoeding', 'overig'];
// Soorten van bankregels die geen kosten zijn: privé-opname ('loon') en verrekening (terugbetaling van voorgeschoten kosten).
const NOT_COSTS = ['prive', 'verrekening'];
const CUSTOM_KEY = /^eigen_[a-f0-9]{8}$/;
const catState = async (repo) => { const c = (await repo.getCostCategories()) || {}; return { custom: c.custom || [], hidden: c.hidden || [], labels: c.labels || {} }; };
// Alle geldige soorten (ook verborgen: bestaande kosten houden hun soort).
const categoryKeys = async (repo) => [...CATEGORIES, ...(await catState(repo)).custom.map((x) => x.key)];
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ID = /^[a-z0-9]{6,20}$/;
const bad = (msg) => new HttpError(400, msg);

const guard = (user, write) => {
  perm.requireModule(user, 'financieel');
  perm.require(user, write ? 'costs:write' : 'costs:read');
};

async function parseCost(body, repo) {
  const b = body || {};
  if (typeof b.date !== 'string' || !DATE.test(b.date)) throw bad('Geef een geldige datum op.');
  const amount = typeof b.amount === 'string' ? Number(b.amount.replace(',', '.')) : b.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 100000) throw bad('Geef een bedrag op van meer dan € 0 (hoogstens € 100.000).');
  if (typeof b.category !== 'string' || !(await categoryKeys(repo)).includes(b.category)) throw bad('Kies een soort kosten.');
  const description = typeof b.description === 'string' ? b.description.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (!description) throw bad('Vul een omschrijving in.');
  if (description.length > 200) throw bad('De omschrijving is te lang (hoogstens 200 tekens).');
  let documentId = b.documentId === null || b.documentId === undefined || b.documentId === '' ? null : b.documentId;
  if (documentId !== null && (typeof documentId !== 'string' || !ID.test(documentId) || !(await repo.getDocument(documentId)))) throw bad('Kies een document uit de lijst.');
  // privatePaid: met privégeld betaald (voorgeschoten); telt als kosten, en wordt later terugbetaald met een bankregel van soort
  // 'verrekening' (zie bank.js, settles). Zo'n kostenpost hoort nooit bij een eigen zakelijke afschrijving.
  if (b.privatePaid !== undefined && typeof b.privatePaid !== 'boolean') throw bad('Geef bij privé betaald ja of nee op.');
  return { date: b.date, amount: Math.round(amount * 100) / 100, category: b.category, description, documentId, privatePaid: b.privatePaid === true };
}
const parseCostId = (id) => { if (typeof id !== 'string' || !ID.test(id)) throw new HttpError(404, 'Kostenpost niet gevonden.'); return id; };

// GET /api/costs?year=JJJJ (zonder jaar: alles).
async function listCosts({ user, repo, query }) {
  guard(user, false);
  const year = query && query.year;
  if (year !== undefined && !/^\d{4}$/.test(String(year))) throw bad('Geef een jaar op als JJJJ.');
  const list = (await repo.listCosts()).filter((c) => !year || c.date.startsWith(`${year}-`)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return { status: 200, jsonBody: { costs: list, categories: CATEGORIES } };
}

// Hoe goed een afschrijving op datum bij een kostenpost past (lager is beter; null = past niet): van 3 dagen vóór tot 14 dagen na de bon, en
// tot 45 dagen na een factuur die per mail is ontvangen (viaMail), omdat die vaak later wordt betaald. Bij gelijke afstand gaat een
// afschrijving ná de bon voor. Ook gebruikt bij het importeren van een afschrift (bank.js).
function dateScore(cost, txDate) {
  const d = Math.round((Date.parse(txDate) - Date.parse(cost.date)) / 86400000);
  return d < -3 || d > (cost.viaMail ? 45 : 14) ? null : Math.abs(d) + (d < 0 ? 0.5 : 0);
}

// Een bon van iets dat al als afschrijving is geïmporteerd: koppel de nieuwe kostenpost meteen aan die bankregel (zelfde regel als bij de
// import, zie importBank: precies hetzelfde bedrag en de datum volgens dateScore, de dichtstbijzijnde). Zo telt de uitgave niet dubbel. Niet als de kostenpost al voor een bepaalde regel is (bon achteraf).
async function linkToBank(repo, cost) {
  const txs = await repo.listBankTx();
  let best = null;
  for (const t of txs) {
    if (t.costId || t.amount >= 0 || NOT_COSTS.includes(t.category) || Math.abs(cost.amount + t.amount) > 0.005) continue;
    const score = dateScore(cost, t.date);
    if (score === null) continue;
    if (!best || score < best.score) best = { t, score };
  }
  if (!best) return null;
  const next = { ...best.t, costId: cost.id, category: cost.category, include: true };
  await repo.saveBankTxs([next]);
  return next;
}

// viaMail komt alleen van inbox.js, nooit uit een verzoek.
async function createCost({ user, repo, body, now = new Date(), viaMail = false }) {
  guard(user, true);
  const cost = { id: crypto.randomBytes(8).toString('hex'), ...(await parseCost(body, repo)), ...(viaMail ? { viaMail: true } : {}), by: user.email, at: now.toISOString() };
  await repo.saveCost(cost);
  const tx = (body && body.linkBank === false) || cost.privatePaid ? null : await linkToBank(repo, cost);
  return { status: 201, jsonBody: { ...cost, ...(tx ? { bankTx: { id: tx.id, date: tx.date, counterparty: tx.counterparty || '', amount: tx.amount } } : {}) } };
}

async function updateCost({ user, repo, params, body }) {
  guard(user, true);
  const cur = await repo.getCost(parseCostId(params.id));
  if (!cur) throw new HttpError(404, 'Kostenpost niet gevonden.');
  const next = { ...cur, ...(await parseCost(body, repo)) };
  const txs = await repo.listBankTx();
  if (next.privatePaid && txs.some((t) => t.costId === next.id)) throw bad('Deze kosten horen bij een zakelijke afschrijving; haal die koppeling eerst weg (bij Bankregels).');
  if (!next.privatePaid && txs.some((t) => (t.settles || []).includes(next.id))) throw bad('Deze kosten zijn al verrekend; haal ze eerst weg bij de verrekening (bij Bankregels).');
  await repo.saveCost(next);
  return { status: 200, jsonBody: next };
}

async function deleteCost({ user, repo, params }) {
  guard(user, true);
  const id = parseCostId(params.id);
  await repo.deleteCost(id);
  // Hoorde er een bankregel bij, dan telt die weer zelf mee.
  // Was hij voorgeschoten en verrekend, dan valt hij uit die verrekening.
  const linked = (await repo.listBankTx()).filter((t) => t.costId === id || (t.settles || []).includes(id));
  if (linked.length) await repo.saveBankTxs(linked.map((t) => ({ ...t, costId: t.costId === id ? null : t.costId, ...(t.settles ? { settles: t.settles.filter((x) => x !== id) } : {}) })));
  return { status: 204 };
}

// Terugkerende kosten (bijvoorbeeld een verzekering per jaar of internet per maand): één rij per afspraak (RowKey rcost:<id>), met een
// begindatum, een herhaling en optioneel een einddatum. De app rekent de data zelf uit: voorbije keren tellen mee als kosten, latere als
// verwacht (voorspelling in het jaaroverzicht). Er komen dus geen losse kostenposten bij; zo kan niets dubbel tellen.
// 'werkdag': een bedrag per gewerkte dag (zoals een thuiswerkvergoeding); de app telt de dagen met opvang zelf (geschreven en geplande uren).
const INTERVALS = ['maand', 'kwartaal', 'jaar', 'werkdag'];
async function parseRecurring(body, repo) {
  const b = body || {};
  const { date, privatePaid, ...rest } = await parseCost({ ...b, date: b.start, privatePaid: undefined }, repo);   // voorgeschoten: alleen losse kosten
  if (!INTERVALS.includes(b.interval)) throw bad('Kies hoe vaak de kosten terugkomen.');
  const end = b.end === null || b.end === undefined || b.end === '' ? null : b.end;
  if (end !== null && (typeof end !== 'string' || !DATE.test(end))) throw bad('Geef een geldige einddatum op.');
  if (end !== null && end < date) throw bad('De einddatum ligt vóór de begindatum.');
  // Vaste verdeling: alleen het zakelijke deel (percentage) telt als kosten. 'private': privé betaald, de opvang vergoedt het zakelijke deel
  // (via een overboeking met soort 'vergoeding'). Oude rijen zonder deze velden: 100% en niet privé.
  const raw = b.pct === undefined || b.pct === null || b.pct === '' ? 100 : typeof b.pct === 'string' ? Number(b.pct.replace(',', '.').replace('%', '').trim()) : b.pct;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 100) throw bad('Geef het zakelijke deel op als percentage van meer dan 0 tot en met 100.');
  if (b.private !== undefined && typeof b.private !== 'boolean') throw bad('Geef bij privé betaald ja of nee op.');
  return { start: date, end, interval: b.interval, ...rest, pct: Math.round(raw * 100) / 100, private: b.private === true };
}

// GET /api/costs/recurring
async function listRecurringCosts({ user, repo }) {
  guard(user, false);
  const list = (await repo.listRecurringCosts()).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  return { status: 200, jsonBody: { recurring: list, intervals: INTERVALS } };
}
async function createRecurringCost({ user, repo, body, now = new Date() }) {
  guard(user, true);
  const r = { id: crypto.randomBytes(8).toString('hex'), ...(await parseRecurring(body, repo)), by: user.email, at: now.toISOString() };
  await repo.saveRecurringCost(r);
  return { status: 201, jsonBody: r };
}
async function updateRecurringCost({ user, repo, params, body }) {
  guard(user, true);
  const cur = await repo.getRecurringCost(parseCostId(params.id));
  if (!cur) throw new HttpError(404, 'Terugkerende kosten niet gevonden.');
  const next = { ...cur, ...(await parseRecurring(body, repo)) };
  await repo.saveRecurringCost(next);
  return { status: 200, jsonBody: next };
}
async function deleteRecurringCost({ user, repo, params }) {
  guard(user, true);
  await repo.deleteRecurringCost(parseCostId(params.id));
  return { status: 204 };
}

// GET /api/costs/categories: de soorten in volgorde (standaard, eigen, overig als laatste), met naam en of ze verborgen zijn.
async function categoryList(repo) {
  const st = await catState(repo), hidden = new Set(st.hidden);
  const std = (key) => ({ key, label: st.labels[key] || LABELS[key], defaultLabel: LABELS[key], standard: true, fixed: FIXED.includes(key), hidden: hidden.has(key) });
  return [...CATEGORIES.filter((k) => k !== 'overig').map(std), ...st.custom.map((x) => ({ key: x.key, label: x.label, standard: false, fixed: false, hidden: hidden.has(x.key) })), std('overig')];
}
async function listCostCategories({ user, repo, env = process.env }) {
  guard(user, false);
  return { status: 200, jsonBody: { categories: await categoryList(repo), scan: require('./receipts').scanAvailable(env) } };   // scan: bonnen herkennen is ingesteld
}
const catLabel = (v, list, except) => {
  const t = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!t) throw bad('Geef de soort een naam.');
  if (t.length > 60) throw bad('De naam is te lang (hoogstens 60 tekens).');
  if (list.some((c) => c.key !== except && c.label.toLowerCase() === t.toLowerCase())) throw bad(`De soort "${t}" bestaat al.`);
  return t;
};
// POST /api/costs/categories { label }: een eigen soort toevoegen.
async function createCostCategory({ user, repo, body }) {
  guard(user, true);
  const st = await catState(repo), list = await categoryList(repo);
  if (st.custom.length >= 50) throw bad('Er kunnen hoogstens 50 eigen soorten zijn.');
  const c = { key: `eigen_${crypto.randomBytes(4).toString('hex')}`, label: catLabel(body && body.label, list) };
  await repo.setCostCategories({ ...st, custom: [...st.custom, c] });
  return { status: 201, jsonBody: { categories: await categoryList(repo) } };
}
const catKeyOf = async (repo, key) => {
  if (typeof key !== 'string' || !(CATEGORIES.includes(key) || CUSTOM_KEY.test(key)) || !(await categoryKeys(repo)).includes(key)) throw new HttpError(404, 'Soort niet gevonden.');
  return key;
};
// PUT /api/costs/categories/{key} { label?, hidden? }: een andere naam (een lege naam bij een standaardsoort zet de standaardnaam terug) of verbergen.
async function updateCostCategory({ user, repo, params, body }) {
  guard(user, true);
  const key = await catKeyOf(repo, params.key), b = body || {}, st = await catState(repo), list = await categoryList(repo);
  if (b.label !== undefined) {
    if (CATEGORIES.includes(key)) {
      const labels = { ...st.labels };
      if (b.label === '' || b.label === null || String(b.label).trim() === LABELS[key]) delete labels[key]; else labels[key] = catLabel(b.label, list, key);
      st.labels = labels;
    } else st.custom = st.custom.map((x) => (x.key === key ? { ...x, label: catLabel(b.label, list, key) } : x));
  }
  if (b.hidden !== undefined) {
    if (typeof b.hidden !== 'boolean') throw bad('Ongeldige keuze.');
    if (b.hidden && FIXED.includes(key)) throw bad('Deze soort heeft een eigen betekenis in de app en kan niet verborgen worden.');
    st.hidden = b.hidden ? [...new Set([...st.hidden, key])] : st.hidden.filter((k) => k !== key);
  }
  await repo.setCostCategories(st);
  return { status: 200, jsonBody: { categories: await categoryList(repo) } };
}
// DELETE /api/costs/categories/{key}: alleen een eigen soort die nergens bij hoort; anders verbergen (dan houden de bestaande regels hun soort).
async function deleteCostCategory({ user, repo, params }) {
  guard(user, true);
  const key = await catKeyOf(repo, params.key);
  if (CATEGORIES.includes(key)) throw bad('Een standaardsoort kan niet weg; verberg hem.');
  const used = (await repo.listCosts()).some((c) => c.category === key) || (await repo.listRecurringCosts()).some((c) => c.category === key) || (await repo.listBankTx()).some((t) => t.category === key);
  if (used) throw new HttpError(409, 'Deze soort hoort al bij kosten of bankregels. Verberg hem: dan houden die hun soort.');
  const st = await catState(repo);
  await repo.setCostCategories({ ...st, custom: st.custom.filter((x) => x.key !== key), hidden: st.hidden.filter((k) => k !== key) });
  return { status: 200, jsonBody: { categories: await categoryList(repo) } };
}

module.exports = { dateScore, parseCost, categoryList, NOT_COSTS, COST_CATEGORIES: CATEGORIES, categoryKeys, listCostCategories, createCostCategory, updateCostCategory, deleteCostCategory, listCosts, createCost, updateCost, deleteCost, listRecurringCosts, createRecurringCost, updateRecurringCost, deleteRecurringCost };
