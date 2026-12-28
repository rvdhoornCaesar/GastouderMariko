const { HttpError } = require('./errors');
const perm = require('./permissions');
const docs = require('./documents');
const costs = require('./costs');
const receipts = require('./receipts');

// Het bakje met binnengekomen facturen (Financieel → Kosten): bijlagen uit gemailde facturen (zie inbound.js). De beheerder bekijkt een
// factuur, slaat hem op als kosten (dan komt het bestand in Documenten) of gooit hem weg. Er wordt nooit iets vanzelf geboekt.
const ID = /^[a-z0-9]{6,20}$/;
const guard = (user) => {
  for (const m of ['financieel', 'documenten']) perm.requireModule(user, m);
  perm.require(user, 'costs:write'); perm.require(user, 'documents:write');
};
async function itemOf(repo, id) {
  const item = typeof id === 'string' && ID.test(id) ? await repo.getInboxItem(id) : null;
  if (!item) throw new HttpError(404, 'Deze factuur staat niet meer in het bakje.');
  return item;
}
async function fileOf(repo, item) {
  const buf = await repo.getDocumentFile(item.id);
  if (!buf) throw new HttpError(404, 'Het bestand van deze factuur is niet (meer) aanwezig.');
  return buf;
}
const view = ({ hash, ...rest }) => rest;

async function listInbox({ user, repo }) {
  guard(user);
  return { status: 200, jsonBody: { items: (await repo.listInbox()).map(view) } };
}
async function downloadInbox({ user, repo, params }) {
  guard(user);
  const item = await itemOf(repo, params.id);
  return docs.fileResponse(item, await fileOf(repo, item));
}

// Factuur lezen: een pdf met het factuurmodel, een foto met het bonnenmodel. De uitkomst wordt bewaard, zodat opnieuw openen geen pagina van
// het maandtegoed kost.
async function scanInbox({ user, repo, params, env = process.env, ...opts }) {
  guard(user);
  const item = await itemOf(repo, params.id);
  if (item.scan) return { status: 200, jsonBody: item.scan };
  const scan = await receipts.analyze((await fileOf(repo, item)).toString('base64'), { model: item.contentType === 'application/pdf' ? 'invoice' : 'receipt', env, ...opts });
  if (await repo.getInboxItem(item.id)) await repo.saveInboxItem({ ...item, scan });   // intussen verwerkt of weggegooid: niet terugzetten
  return { status: 200, jsonBody: scan };
}

// Opslaan als kosten: { date, amount, category, description, privatePaid }. Volgorde: document, kostenpost, dan pas uit het bakje. Ging het de
// vorige keer halverwege mis, dan levert opnieuw opslaan geen tweede kostenpost op.
async function bookInbox({ user, repo, params, body, now = new Date() }) {
  guard(user);
  const item = await itemOf(repo, params.id);
  const cost = await costs.parseCost({ ...(body || {}), documentId: null }, repo);
  const earlier = (await repo.listCosts()).find((c) => c.documentId === item.id);
  if (earlier) { await repo.deleteInboxItem(item.id); return { status: 200, jsonBody: earlier }; }
  await fileOf(repo, item);
  const amount = `€ ${cost.amount.toFixed(2).replace('.', ',')}`, label = ((await costs.categoryList(repo)).find((c) => c.key === cost.category) || {}).label || cost.category;
  const ext = item.fileName.split('.').pop(), plain = cost.description.replace(/[^\p{L}\p{N} .,&-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  await repo.saveDocument({ id: item.id, title: `${cost.date} ${cost.description}`.slice(0, 119 - amount.length) + ` ${amount}`, category: 'bon', childId: null, agencyId: null, expires: null, period: cost.date,
    note: `Kosten: ${label}. Per mail ontvangen op ${item.at.slice(0, 10)}: ${item.subject || '(geen onderwerp)'}`.slice(0, 500),
    fileName: `factuur ${cost.date} ${plain} ${amount.slice(2)}.${ext}`, contentType: item.contentType, size: item.size, by: user.email, at: now.toISOString() });
  const r = await costs.createCost({ user, repo, body: { ...body, documentId: item.id }, now, viaMail: true });
  await repo.deleteInboxItem(item.id);
  return r;
}

async function deleteInbox({ user, repo, params }) {
  guard(user);
  const id = String(params.id || '');
  if (ID.test(id) && (await repo.getInboxItem(id))) {
    if (!(await repo.getDocument(id))) await repo.deleteDocumentFile(id);   // al (half) opgeslagen: het bestand hoort dan bij het document
    await repo.deleteInboxItem(id);
  }
  return { status: 204 };
}

module.exports = { listInbox, downloadInbox, scanInbox, bookInbox, deleteInbox };
