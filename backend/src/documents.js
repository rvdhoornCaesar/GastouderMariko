const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');

// Module Documenten: bestanden van de gastouder bewaren, zoals de getekende risico-inventarisatie (RI), het pedagogisch beleids- of
// ontwikkelplan, het vluchtplan, betaalbewijzen van ouders, VOG en EHBO-certificaat. Alleen als de module aanstaat voor de organisatie
// (zie billing.js) en met het recht documents:read (iedereen) of documents:write (beheerder).
// De gegevens staan in de instellingentabel (doc:<id>), het bestand in Blob Storage (zie repo.js). Uitbetalingsspecificaties komen uit Portabase (zie importPayouts in handlers.js).
// jaaroverzicht, kwalificatie, inspectie, bureau en formulier: uit Portabase → Downloads (zie importDownloads in handlers.js).
const CATEGORIES = ['ri', 'beleidsplan', 'vluchtplan', 'betaalbewijs', 'vog', 'ehbo', 'kwalificatie', 'inspectie', 'contract', 'bon', 'uitbetaling', 'jaaroverzicht', 'bureau', 'formulier', 'overig'];   // bon: bon of factuur bij kosten; uitbetaling: specificatie uit Portabase (Financieel plus)
const MAX_BYTES = 10 * 1024 * 1024;
// Toegestane soorten bestanden, op extensie. Het type dat terug wordt gestuurd komt altijd uit deze lijst, nooit uit het verzoek.
const TYPES = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', txt: 'text/plain',
};
// Kenmerkende begintekens van een paar soorten, zodat een bestand met een verkeerde extensie wordt geweigerd.
const MAGIC = { pdf: [0x25, 0x50, 0x44, 0x46], png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff], jpeg: [0xff, 0xd8, 0xff], docx: [0x50, 0x4b], xlsx: [0x50, 0x4b] };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z0-9]{6,20}$/;
const bad = (msg) => new HttpError(400, msg);
const newId = () => crypto.randomBytes(8).toString('hex');

const text = (v, max, what, required = false) => {
  const t = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (required && !t) throw bad(`Vul ${what} in.`);
  if (t.length > max) throw bad(`${what[0].toUpperCase()}${what.slice(1)} is te lang (hoogstens ${max} tekens).`);
  return t;
};
const extOf = (name) => { const m = /\.([a-z0-9]{1,5})$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''; };

// De gegevens van een document (bij uploaden en wijzigen).
async function parseMeta(body, repo) {
  const b = body || {};
  if (!CATEGORIES.includes(b.category)) throw bad('Kies een soort document.');
  const title = text(b.title, 120, 'een titel', true);
  const note = text(b.note, 500, 'de notitie');
  const expires = b.expires === null || b.expires === undefined || b.expires === '' ? null : b.expires;
  if (expires !== null && (typeof expires !== 'string' || !DATE.test(expires) || Number.isNaN(new Date(expires).getTime()))) throw bad('Geef de vervaldatum op als datum.');
  let childId = b.childId === null || b.childId === undefined || b.childId === '' ? null : b.childId;
  if (childId !== null) {
    if (typeof childId !== 'string' || !ID.test(childId) || !(await repo.getChild(childId))) throw bad('Kies een kind uit de lijst.');
  }
  // period: de datum of maand waar het document over gaat (bij een bon de datum van de aankoop); bepaalt de jaarmap en de volgorde.
  // agencyId: het gastouderbureau waar het document bij hoort (null = eigen document). Niet meegestuurd: blijft zoals het was.
  let agency = {};
  if (b.agencyId !== undefined) {
    const agencyId = b.agencyId === null || b.agencyId === '' ? null : b.agencyId;
    if (agencyId !== null && (typeof agencyId !== 'string' || !(await repo.listAgencies()).some((a) => a.id === agencyId))) throw bad('Kies een gastouderbureau uit de lijst.');
    agency = { agencyId };
  }
  if (b.period !== undefined && b.period !== null && b.period !== '' && (typeof b.period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(b.period))) throw bad('Geef de periode op als JJJJ-MM of JJJJ-MM-DD.');
  return { title, category: b.category, childId, expires, note, ...agency, ...(b.period ? { period: b.period } : {}) };
}

const guard = (user, write) => {
  perm.requireModule(user, 'documenten');
  perm.require(user, write ? 'documents:write' : 'documents:read');
};
const view = (d) => ({ id: d.id, title: d.title, category: d.category, childId: d.childId || null, agencyId: d.agencyId || null, expires: d.expires || null, note: d.note || '',
  fileName: d.fileName, contentType: d.contentType, size: d.size, by: d.by, at: d.at, ...(d.period ? { period: d.period } : {}), ...(d.unseen ? { unseen: true } : {}) });   // unseen: automatisch opgehaald en nog niet bekeken   // period: maand waar het over gaat (uitbetalingen)
const parseDocId = (id) => { if (typeof id !== 'string' || !ID.test(id)) throw new HttpError(404, 'Document niet gevonden.'); return id; };

// Documenten van vóór het veld agencyId: het bureau afleiden uit wat er uit Portabase is opgehaald (uitbetalingen en pdl:<bureau>) en anders
// uit de notitie "Uit Portabase (<naam>)". Alleen bij het tonen; er wordt niets weggeschreven (dat gebeurt pas als de gebruiker het document wijzigt).
async function derivedAgencies(repo, list) {
  const old = list.filter((d) => d.agencyId === undefined);
  if (!old.length) return new Map();
  const found = new Map(), payouts = await repo.listPayouts();
  for (const p of payouts) if (p.docId && p.agencyId) found.set(p.docId, p.agencyId);
  const ids = new Set([...(await repo.getAgencyLinks()).map((l) => l.agencyId), ...payouts.map((p) => p.agencyId)]);
  for (const id of ids) {
    const sync = id && (await repo.getDownloadSync(id));
    for (const it of Object.values((sync && sync.items) || {})) if (it && it.docId && it.docId !== 'geen') found.set(it.docId, id);
  }
  const byName = new Map((await repo.listAgencies()).map((a) => [String(a.name).trim().toLowerCase(), a.id]));
  const out = new Map();
  for (const d of old) {
    const m = /Portabase \(([^)]+)\)/.exec(d.note || '');
    const id = found.get(d.id) || (m && byName.get(m[1].trim().toLowerCase()));
    if (id) out.set(d.id, id);
  }
  return out;
}

async function listDocuments({ user, repo }) {
  guard(user, false);
  const raw = await repo.listDocuments(), derived = await derivedAgencies(repo, raw);
  const list = raw.map((d) => (d.agencyId === undefined && derived.has(d.id) ? { ...d, agencyId: derived.get(d.id) } : d)).map(view).sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title, 'nl'));
  return { status: 200, jsonBody: { documents: list, categories: CATEGORIES, maxBytes: MAX_BYTES, types: Object.keys(TYPES) } };
}

// Uploaden: { title, category, childId?, expires?, note?, fileName, file (base64) }. Eerst het bestand, dan de gegevens: mislukt het
// bestand, dan staat er geen document zonder bestand.
async function uploadDocument({ user, repo, body, now = new Date() }) {
  guard(user, true);
  const meta = await parseMeta(body, repo);
  const fileName = text(body && body.fileName, 150, 'de bestandsnaam', true).replace(/[\\/"]/g, '_');
  const ext = extOf(fileName);
  if (!TYPES[ext]) throw bad(`Dit soort bestand kan niet. Toegestaan: ${Object.keys(TYPES).join(', ')}.`);
  if (!body || typeof body.file !== 'string' || !body.file.length) throw bad('Kies een bestand.');
  if (body.file.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) throw bad('Het bestand is te groot (hoogstens 10 MB).');
  const buf = Buffer.from(body.file, 'base64');
  if (!buf.length) throw bad('Het bestand is leeg.');
  if (buf.length > MAX_BYTES) throw bad('Het bestand is te groot (hoogstens 10 MB).');
  const magic = MAGIC[ext];
  if (magic && !magic.every((x, i) => buf[i] === x)) throw bad(`Het bestand lijkt geen echt .${ext}-bestand.`);
  const doc = { id: newId(), ...meta, fileName, contentType: TYPES[ext], size: buf.length, by: user.email, at: now.toISOString() };
  await repo.putDocumentFile(doc.id, buf, doc.contentType);
  await repo.saveDocument(doc);
  return { status: 201, jsonBody: view(doc) };
}

// Nieuwe documenten als gezien markeren: { ids: [...] } of { all: true } (iedereen die documenten mag zien).
async function markDocumentsSeen({ user, repo, body }) {
  guard(user, false);
  const ids = body && Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string' && ID.test(x)).slice(0, 1000) : [];
  const all = !!(body && body.all === true);
  for (const d of await repo.listDocuments()) if (d.unseen && (all || ids.includes(d.id))) { const { unseen, ...rest } = d; await repo.saveDocument(rest); }
  return { status: 204 };
}

// Gegevens wijzigen (titel, soort, kind, vervaldatum, notitie); het bestand blijft hetzelfde.
async function updateDocument({ user, repo, params, body }) {
  guard(user, true);
  const doc = await repo.getDocument(parseDocId(params.id));
  if (!doc) throw new HttpError(404, 'Document niet gevonden.');
  const next = { ...doc, ...(await parseMeta(body, repo)) };
  await repo.saveDocument(next);
  return { status: 200, jsonBody: view(next) };
}

// Verwijderen: eerst het bestand, dan de gegevens (zo blijft er nooit een bestand achter zonder vermelding). Het bestand is daarna nog een
// tijd terug te halen via het zacht verwijderen van Blob Storage (zie infra en README).
async function deleteDocument({ user, repo, params }) {
  guard(user, true);
  const id = parseDocId(params.id);
  if (await repo.getDocument(id)) {
    await repo.deleteDocumentFile(id);
    await repo.deleteDocument(id);
  }
  return { status: 204 };
}

// Downloaden: altijd als bijlage, met het type uit de lijst hierboven, zodat de browser een bestand nooit als pagina van de app opent.
async function downloadDocument({ user, repo, params }) {
  guard(user, false);
  const doc = await repo.getDocument(parseDocId(params.id));
  if (!doc) throw new HttpError(404, 'Document niet gevonden.');
  const buf = await repo.getDocumentFile(doc.id);
  if (!buf) throw new HttpError(404, 'Het bestand van dit document is niet (meer) aanwezig.');
  return fileResponse(doc, buf);
}
function fileResponse(doc, buf) {
  const ascii = doc.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return {
    status: 200, body: buf,
    headers: { 'content-type': TYPES[extOf(doc.fileName)] || 'application/octet-stream', 'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`,
      'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'; sandbox" },
  };
}

module.exports = { fileResponse, TYPES, MAGIC, CATEGORIES, MAX_BYTES, markDocumentsSeen, listDocuments, uploadDocument, updateDocument, deleteDocument, downloadDocument };
