const { HttpError } = require('./errors');

// Modules en prijzen (voorbereiding op betaald gebruik; er wordt nog niets gefactureerd, alleen berekend en getoond bij Admin).
//
// - Basis: alles wat de app nu kan. Prijs standaard per actief kind per maand, met een maximum.
// - Modules: extra functies die per organisatie aan of uit staan. Per module een eigen prijsmodel: een vast bedrag per maand, of per actief
//   kind (met een optioneel maximum). Een module kan een proefperiode hebben (tot en met een maand); in die maanden kost hij niets.
// - Actief kind in een maand: een kind met geschreven uren (vanaf de begindatum), een 0-registratie, of een contract met vaste uren per maand
//   dat in die maand loopt.
// - Per organisatie kan platformbeheer van de standaard afwijken: een eigen prijs voor de basis of een module, een korting in procenten op
//   het totaal, en gratis tot en met een maand.
//
// Opslag (gedeelde tabel organisations, zodat het los staat van de gegevens van de organisatie en de organisatierij zelf niet verandert):
//   PartitionKey 'platform', RowKey 'pricing'  -> standaardprijzen { basis, modules: { <key>: prijs } }
//   PartitionKey 'plans',    RowKey <orgId>    -> { modules: { <key>: { on, trialUntil } }, pricing: { basis?, modules?, discountPct, freeUntil, note } }
const MODULES = [
  { key: 'documenten', name: 'Documenten', description: 'Documenten bewaren, zoals de risico-inventarisatie, het pedagogisch ontwikkelplan, het vluchtplan en betaalbewijzen, met vervaldatums.' },
  { key: 'financieel', name: 'Financieel plus', description: 'Kosten bijhouden, jaaroverzicht voor de belastingaangifte en bankafschriften koppelen aan de betalingen van het bureau.' },
];
const MODULE_KEYS = MODULES.map((m) => m.key);
const DEFAULT_PRICING = {
  basis: { model: 'kind', amount: 1, max: 10 },
  modules: { documenten: { model: 'vast', amount: 3, max: null }, financieel: { model: 'vast', amount: 3, max: null } },
};
const MODELS = ['vast', 'kind'];
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const bad = (msg) => new HttpError(400, msg);
const round2 = (n) => Math.round(n * 100) / 100;

// Een bedrag in euro's: 0 tot en met 1000, op centen.
function parseAmount(x, what) {
  const n = typeof x === 'string' ? Number(x.replace(',', '.')) : x;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1000) throw bad(`Ongeldig bedrag voor ${what}: kies een bedrag van € 0 tot € 1000.`);
  return round2(n);
}
// Een prijs: { model: 'vast' | 'kind', amount, max } (max alleen bij per kind; null = geen maximum).
function parsePrice(p, what) {
  if (!p || typeof p !== 'object') throw bad(`Geef een prijs op voor ${what}.`);
  if (!MODELS.includes(p.model)) throw bad(`Kies voor ${what} een vast bedrag per maand of een bedrag per kind.`);
  const amount = parseAmount(p.amount, what);
  const max = p.model === 'kind' && p.max !== null && p.max !== undefined && p.max !== '' ? parseAmount(p.max, `het maximum van ${what}`) : null;
  return { model: p.model, amount, max };
}
const parseMonthOpt = (x, what) => {
  if (x === null || x === undefined || x === '') return null;
  if (typeof x !== 'string' || !MONTH.test(x)) throw bad(`Geef ${what} op als maand (JJJJ-MM).`);
  return x;
};
const nameOf = (key) => (key === 'basis' ? 'de basis' : `de module ${(MODULES.find((m) => m.key === key) || {}).name || key}`);

function parsePricing(body) {
  const b = body || {};
  const modules = {};
  for (const key of MODULE_KEYS) modules[key] = parsePrice((b.modules || {})[key] || DEFAULT_PRICING.modules[key], nameOf(key));
  return { basis: parsePrice(b.basis, nameOf('basis')), modules };
}

// Het plan van een organisatie: welke modules aanstaan en de afwijkende prijsafspraken.
function parsePlan(body) {
  const b = body || {};
  const modules = {};
  for (const [key, m] of Object.entries(b.modules || {})) {
    if (!MODULE_KEYS.includes(key)) throw bad(`Onbekende module: ${key}.`);
    if (!m || typeof m.on !== 'boolean') throw bad(`Geef aan of ${nameOf(key)} aan of uit staat.`);
    modules[key] = { on: m.on, trialUntil: parseMonthOpt(m.trialUntil, `de proefperiode van ${nameOf(key)}`) };
  }
  const p = b.pricing || {};
  const own = {};
  for (const [key, price] of Object.entries(p.modules || {})) {
    if (!MODULE_KEYS.includes(key)) throw bad(`Onbekende module: ${key}.`);
    if (price) own[key] = parsePrice(price, nameOf(key));
  }
  const discount = p.discountPct === undefined || p.discountPct === null || p.discountPct === '' ? 0 : Number(p.discountPct);
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) throw bad('De korting moet tussen 0 en 100 procent liggen.');
  const note = typeof p.note === 'string' ? p.note.trim().slice(0, 200) : '';
  return {
    modules,
    pricing: { basis: p.basis ? parsePrice(p.basis, nameOf('basis')) : null, modules: own, discountPct: round2(discount), freeUntil: parseMonthOpt(p.freeUntil, 'gratis tot en met'), note },
  };
}
const EMPTY_PLAN = { modules: {}, pricing: { basis: null, modules: {}, discountPct: 0, freeUntil: null, note: '' } };

// Staat een module aan voor een organisatie in een maand (proefperiode telt als aan)?
const moduleOn = (plan, key) => !!(plan && plan.modules && plan.modules[key] && plan.modules[key].on);
const activeModules = (plan) => MODULE_KEYS.filter((k) => moduleOn(plan, k));

// Het bedrag van één prijs bij een aantal actieve kinderen.
function priceOf(price, active) {
  if (price.model === 'vast') return price.amount;
  const total = price.amount * active;
  return round2(price.max !== null && price.max !== undefined ? Math.min(total, price.max) : total);
}
const describe = (price) => (price.model === 'vast' ? `€ ${price.amount.toFixed(2)} per maand` : `€ ${price.amount.toFixed(2)} per kind${price.max !== null && price.max !== undefined ? `, maximaal € ${price.max.toFixed(2)}` : ''}`);

// Het maandbedrag van een organisatie: regels voor de basis en elke module die aanstaat, korting en gratis periode. Zonder actieve kinderen
// kost de basis per kind niets; een vaste prijs geldt altijd zolang de organisatie actief is.
function monthBill({ month, active, plan, defaults }) {
  const p = (plan && plan.pricing) || EMPTY_PLAN.pricing;
  const lines = [];
  const basisPrice = p.basis || defaults.basis;
  lines.push({ key: 'basis', name: 'Basis', price: basisPrice, own: !!p.basis, describe: describe(basisPrice), amount: priceOf(basisPrice, active), trial: false });
  for (const key of activeModules(plan)) {
    const price = (p.modules && p.modules[key]) || defaults.modules[key] || DEFAULT_PRICING.modules[key];
    const trialUntil = plan.modules[key].trialUntil;
    const trial = !!(trialUntil && month <= trialUntil);
    lines.push({ key, name: (MODULES.find((m) => m.key === key) || {}).name || key, price, own: !!(p.modules && p.modules[key]), describe: describe(price), amount: trial ? 0 : priceOf(price, active), trial, trialUntil });
  }
  const subtotal = round2(lines.reduce((t, l) => t + l.amount, 0));
  const free = !!(p.freeUntil && month <= p.freeUntil);
  const discount = free ? 0 : round2(subtotal * (p.discountPct || 0) / 100);
  return { month, active, lines, subtotal, discountPct: p.discountPct || 0, discount, free, freeUntil: p.freeUntil || null, total: free ? 0 : round2(subtotal - discount), note: p.note || '' };
}

// Actieve kinderen van een organisatie in een maand: geschreven uren (vanaf de begindatum), een 0-registratie, of vaste uren per maand
// (contract met begin en einde dat de maand raakt, zoals in het Overzicht; niet vóór de maand van de begindatum). Alleen het aantal.
async function activeChildren(orgRepo, month) {
  const children = await orgRepo.listChildren();
  const owner = new Map(children.flatMap((c) => c.contracts.map((k) => [k.id, c.id])));
  const startDate = await orgRepo.getStartDate();
  const ids = new Set();
  for (const e of await orgRepo.listEntriesOfMonth(month)) if ((!startDate || e.date >= startDate) && owner.has(e.contractId)) ids.add(owner.get(e.contractId));
  const fixed = (k) => Number(k.monthlyHours) > 0 && k.start && k.end && k.start.slice(0, 7) <= month && month <= k.end.slice(0, 7);
  if (!(startDate && month < startDate.slice(0, 7))) for (const c of children) if (c.contracts.some(fixed)) ids.add(c.id);
  const known = new Set(children.map((c) => c.id));
  for (const z of await orgRepo.listZeroRegs()) if (z.month === month && known.has(z.childId)) ids.add(z.childId);
  return ids.size;
}

module.exports = { MODULES, MODULE_KEYS, DEFAULT_PRICING, EMPTY_PLAN, parsePricing, parsePlan, moduleOn, activeModules, priceOf, monthBill, activeChildren };
