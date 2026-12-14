const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');

// Module Financieel plus, deel 1: kosten bijhouden voor het jaaroverzicht (opbrengst min kosten, als hulp bij de aangifte; geen belastingadvies).
// Alleen als de module 'financieel' aanstaat en alleen voor de beheerder (costs:read / costs:write): het gaat om de eigen financiën van de
// gastouder. Elke kostenpost is één rij in de instellingentabel (RowKey cost:<id>), zodat back-up, herstel per administratie en export hem
// meenemen. Optioneel hoort er een document (bon of factuur) uit de module Documenten bij.
// vergoeding: vergoeding aan privé voor kosten van de opvang die privé zijn betaald (thuiswerk of werkruimte, telefoon, internet).
const CATEGORIES = ['speelgoed', 'eten', 'uitjes', 'inrichting', 'opleiding', 'verzekering', 'communicatie', 'vergoeding', 'vervoer', 'cadeaus', 'bankkosten', 'website', 'overig'];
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
  if (!CATEGORIES.includes(b.category)) throw bad('Kies een soort kosten.');
  const description = typeof b.description === 'string' ? b.description.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (!description) throw bad('Vul een omschrijving in.');
  if (description.length > 200) throw bad('De omschrijving is te lang (hoogstens 200 tekens).');
  let documentId = b.documentId === null || b.documentId === undefined || b.documentId === '' ? null : b.documentId;
  if (documentId !== null && (typeof documentId !== 'string' || !ID.test(documentId) || !(await repo.getDocument(documentId)))) throw bad('Kies een document uit de lijst.');
  return { date: b.date, amount: Math.round(amount * 100) / 100, category: b.category, description, documentId };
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

async function createCost({ user, repo, body, now = new Date() }) {
  guard(user, true);
  const cost = { id: crypto.randomBytes(8).toString('hex'), ...(await parseCost(body, repo)), by: user.email, at: now.toISOString() };
  await repo.saveCost(cost);
  return { status: 201, jsonBody: cost };
}

async function updateCost({ user, repo, params, body }) {
  guard(user, true);
  const cur = await repo.getCost(parseCostId(params.id));
  if (!cur) throw new HttpError(404, 'Kostenpost niet gevonden.');
  const next = { ...cur, ...(await parseCost(body, repo)) };
  await repo.saveCost(next);
  return { status: 200, jsonBody: next };
}

async function deleteCost({ user, repo, params }) {
  guard(user, true);
  const id = parseCostId(params.id);
  await repo.deleteCost(id);
  // Hoorde er een bankregel bij, dan telt die weer zelf mee.
  const linked = (await repo.listBankTx()).filter((t) => t.costId === id);
  if (linked.length) await repo.saveBankTxs(linked.map((t) => ({ ...t, costId: null })));
  return { status: 204 };
}

// Terugkerende kosten (bijvoorbeeld een verzekering per jaar of internet per maand): één rij per afspraak (RowKey rcost:<id>), met een
// begindatum, een herhaling en optioneel een einddatum. De app rekent de data zelf uit: voorbije keren tellen mee als kosten, latere als
// verwacht (voorspelling in het jaaroverzicht). Er komen dus geen losse kostenposten bij; zo kan niets dubbel tellen.
// 'werkdag': een bedrag per gewerkte dag (zoals een thuiswerkvergoeding); de app telt de dagen met opvang zelf (geschreven en geplande uren).
const INTERVALS = ['maand', 'kwartaal', 'jaar', 'werkdag'];
async function parseRecurring(body, repo) {
  const b = body || {};
  const { date, ...rest } = await parseCost({ ...b, date: b.start }, repo);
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

module.exports = { COST_CATEGORIES: CATEGORIES, listCosts, createCost, updateCost, deleteCost, listRecurringCosts, createRecurringCost, updateRecurringCost, deleteRecurringCost };
