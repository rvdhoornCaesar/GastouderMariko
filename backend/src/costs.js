const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');

// Module Financieel plus, deel 1: kosten bijhouden voor het jaaroverzicht (opbrengst min kosten, als hulp bij de aangifte; geen belastingadvies).
// Alleen als de module 'financieel' aanstaat en alleen voor de beheerder (costs:read / costs:write): het gaat om de eigen financiën van de
// gastouder. Elke kostenpost is één rij in de instellingentabel (RowKey cost:<id>), zodat back-up, herstel per administratie en export hem
// meenemen. Optioneel hoort er een document (bon of factuur) uit de module Documenten bij.
const CATEGORIES = ['speelgoed', 'eten', 'uitjes', 'inrichting', 'opleiding', 'verzekering', 'communicatie', 'vervoer', 'overig'];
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
  await repo.deleteCost(parseCostId(params.id));
  return { status: 204 };
}

module.exports = { COST_CATEGORIES: CATEGORIES, listCosts, createCost, updateCost, deleteCost };
