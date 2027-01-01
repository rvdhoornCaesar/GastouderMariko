const { HttpError } = require('./errors');
const { fixedUsers, sessionToken, sessionCookie, expiredCookie, SESSION_DAYS } = require('./auth');
const P = require('./passwords');
const T = require('./totp');
const perm = require('./permissions');
const { LIMIT, selfOverlap } = require('./agency-links');
const { careInfo, warningsOf, typesOf } = require('./care-types');
const v = require('./validation');
const hoursLogins = require('./hours-logins');
const portabase = require('./portabase');
const { displayNameOf, presetName } = require('./names');
const links = require('./links');

const newId = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0');

// Elke handler krijgt de gebruiker, een repository en de request-data, en geeft { status, jsonBody } terug.
// Alle gegevens zijn gedeeld door de toegestane gebruikers van de omgeving.

async function listChildren({ user, repo }) {
  perm.require(user, 'children:read');
  return { status: 200, jsonBody: await repo.listChildren() };
}

// Een contract mag alleen naar een gastouderbureau verwijzen waarbij deze gastouder is aangesloten (Instellingen); een bestaande verwijzing mag blijven.
// Het gastouderbureau en de soort opvang (gastouder of bso) van een contract: alleen wat voor deze gastouder beschikbaar is. Wat al bij een bestaand
// contract stond mag blijven, ook als het inmiddels niet meer beschikbaar is.
async function careState(repo) {
  const links = await repo.getAgencyLinks(), agencies = await repo.listAgencies();
  return { links, agencies, ...careInfo(links, agencies, await repo.getCareTypes()) };
}
async function checkAgencies(repo, contracts, existing) {
  const state = await careState(repo);
  const before = new Map((existing ? existing.contracts : []).map((k) => [k.id, k]));
  const byId = new Map(state.agencies.map((a) => [a.id, a]));
  const linked = new Set(state.links.map((l) => l.agencyId));
  for (const k of contracts) {
    const old = before.get(k.id);
    if (k.agencyId && !linked.has(k.agencyId) && !(old && old.agencyId === k.agencyId)) throw new HttpError(400, 'Kies een gastouderbureau waarbij de gastouder is aangesloten (zie Instellingen).');
    if (!(old && (old.type || 'gastouder') === k.type) && !state.enabledTypes.includes(k.type)) throw new HttpError(400, `Opvang van het type ${k.type} is niet beschikbaar: geen van je gastouderbureaus doet dat, of je hebt het uitgezet bij Instellingen.`);
    if (k.agencyId && !(old && old.agencyId === k.agencyId && (old.type || 'gastouder') === k.type) && !typesOf(byId.get(k.agencyId)).includes(k.type)) throw new HttpError(400, `Dit gastouderbureau doet geen ${k.type}. Kies een ander bureau of een andere soort opvang.`);
  }
}

async function createChild({ user, repo, body }) {
  perm.require(user, 'children:write');
  if (await agencyRequired(repo, user)) throw new HttpError(400, 'Kies eerst je gastouderbureau(s) bij Instellingen; daarna kun je kinderen toevoegen.');
  const child = { id: newId(), ...v.parseChild(body, newId) };
  child.photo = child.photo ?? null;
  await checkAgencies(repo, child.contracts, null);
  await repo.saveChild(child);
  return { status: 201, jsonBody: child };
}

async function updateChild({ user, repo, params, body }) {
  perm.require(user, 'children:write');
  const id = v.parseId(params.id);
  const existing = await repo.getChild(id);
  if (!existing) throw new HttpError(404, 'Kind niet gevonden.');
  const child = { id, ...v.parseChild(body, newId) };
  if (child.photo === undefined) child.photo = existing.photo || null;   // niet meegestuurd: de foto blijft
  await checkAgencies(repo, child.contracts, existing);

  // Verwijderde contracten nemen hun uren mee.
  const kept = new Set(child.contracts.map((k) => k.id));
  const removed = existing.contracts.map((k) => k.id).filter((cid) => !kept.has(cid));
  if (removed.length) await repo.deleteEntriesOfContracts(removed);

  await repo.saveChild(child);
  const moves = child.contracts.length > 1 ? strayEntries(child.contracts, await repo.listAllEntries()) : new Map();
  if (moves.size) await repo.moveEntriesById(moves);
  return { status: 200, jsonBody: { ...child, ...(moves.size ? { movedEntries: Object.fromEntries(moves) } : {}) } };
}

// Uren die door een gewijzigde periode of een nieuw contract buiten hun eigen contract vallen, horen bij het contract van dit kind dat die dag wel loopt
// (anders rekenen ze met het verkeerde tarief). Alleen als dat er precies één is; anders blijven ze staan, met de waarschuwing 'buiten contract'.
// Geeft een Map van registratie naar nieuw contract.
function strayEntries(contracts, entries) {
  const byId = new Map(contracts.map((k) => [k.id, k]));
  const covers = (k, date) => k.start && k.end && k.start <= date && date <= k.end;
  const moves = new Map();
  for (const e of entries) {
    const own = byId.get(e.contractId);
    if (!own || !own.start || !own.end || covers(own, e.date)) continue;
    const fit = contracts.filter((k) => covers(k, e.date));
    if (fit.length === 1) moves.set(e.id, fit[0].id);
  }
  return moves;
}

// Contracten van een kind samenvoegen: alles wat samen kan, in één keer. Contracten horen bij elkaar als alleen de datums verschillen en de periodes op
// elkaar aansluiten (of overlappen). Het laatst lopende contract blijft en krijgt de hele periode; de uren van de andere gaan mee. De rest blijft apart.
const MERGE_FIELDS = [
  ['tarief', (k) => (k.rate === null || k.rate === undefined ? null : Number(k.rate))],
  ['gastouderbureau', (k) => k.agencyId || null],
  ['soort opvang', (k) => k.type || 'gastouder'],
  ['contractnummer', (k) => (k.number || '').trim()],
  ['vast aantal uren per maand', (k) => Number(k.monthlyHours || 0)],
  ['vaste tijden', (k) => (k.schedule || []).map((d) => (d && d.open ? `${d.from}-${d.to}` : '')).join().replace(/^,+$/, '')],
  // Bij vaste uren per maand is doorbetalen altijd aan, en zonder vaste tijden heeft de optie geen betekenis (zie README, Vakanties).
  ['vakanties doorbetalen', (k) => !(Number(k.monthlyHours) > 0) && (k.schedule || []).some((d) => d && d.open) && !!k.paidHolidays],
];
const mergeDiffs = (a, b) => MERGE_FIELDS.filter(([, get]) => get(a) !== get(b)).map(([name]) => name);
const dayAfter = (date) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
function mergePlan(contracts) {
  const groups = [];
  for (const k of contracts.filter((x) => x.start && x.end).sort((x, y) => x.start.localeCompare(y.start) || x.end.localeCompare(y.end))) {
    const g = groups.find((x) => !mergeDiffs(x.keep, k).length && k.start <= dayAfter(x.keep.end));
    if (!g) { groups.push({ keep: k, start: k.start, ids: [k.id] }); continue; }
    g.ids.push(k.id);
    if (k.end >= g.keep.end) g.keep = k;
  }
  const merges = groups.filter((g) => g.ids.length > 1).map((g) => ({ contract: { ...g.keep, start: g.start }, removedIds: g.ids.filter((id) => id !== g.keep.id) }));
  // Wat apart blijft, met de reden: steeds een contract en het volgende.
  const separate = groups.slice(1).map((g, i) => {
    const a = groups[i], diffs = mergeDiffs(a.keep, g.keep);
    return { a: { start: a.start, end: a.keep.end }, b: { start: g.start, end: g.keep.end }, differs: diffs, gap: g.start > dayAfter(a.keep.end) };
  });
  return { merges, separate };
}

async function mergeContracts({ user, repo, params, body }) {
  perm.require(user, 'children:write');
  const child = await repo.getChild(v.parseId(params.id));
  if (!child) throw new HttpError(404, 'Kind niet gevonden.');
  const { merges, separate } = mergePlan(child.contracts);
  const target = new Map(merges.flatMap((m) => m.removedIds.map((id) => [id, m.contract.id])));   // oud contract -> contract dat blijft
  if (!merges.length || (body && body.preview === true)) return { status: 200, jsonBody: { merges, separate, entries: merges.length ? await repo.countEntriesOfContracts([...target.keys()]) : 0 } };

  // Eerst de uren, dan pas de contracten: gaat het halverwege mis, dan bestaan alle contracten nog en kan het opnieuw.
  let entries = await repo.moveEntries(target);
  const merged = new Map(merges.map((m) => [m.contract.id, m.contract]));
  const saved = { ...child, contracts: child.contracts.filter((k) => !target.has(k.id)).map((k) => merged.get(k.id) || k) };
  await repo.saveChild(saved);
  entries += await repo.moveEntries(target);   // uren die tijdens het samenvoegen nog op een oud contract zijn geschreven
  return { status: 200, jsonBody: { merges, separate, entries, child: saved } };
}

async function deleteChild({ user, repo, params }) {
  perm.require(user, 'children:write');
  const id = v.parseId(params.id);
  const existing = await repo.getChild(id);
  if (existing) {
    await repo.deleteEntriesOfContracts(existing.contracts.map((k) => k.id));
    await repo.deleteChild(id);
  }
  return { status: 204 };
}

async function listEntries({ user, repo, query }) {
  perm.require(user, 'entries:read');
  const startDate = await repo.getStartDate();   // uren van vóór de begindatum van de gastouder worden genegeerd
  const entries = await repo.listEntriesOfMonth(v.parseMonth(query.month));
  return { status: 200, jsonBody: startDate ? entries.filter((e) => e.date >= startDate) : entries };
}

async function createEntry({ user, repo, body }) {
  perm.require(user, 'entries:write');
  const data = v.parseEntry(body);
  const children = await repo.listChildren();
  if (!children.some((c) => c.contracts.some((k) => k.id === data.contractId))) throw new HttpError(400, 'Dat contract bestaat niet.');
  const startDate = await repo.getStartDate();
  if (startDate && data.date < startDate) throw new HttpError(400, 'Vóór de begindatum van de gastouder kun je geen uren invullen.');
  const entry = { id: `${data.date}_${newId()}`, ...data };
  await repo.saveEntry(entry);
  return { status: 201, jsonBody: entry };
}

// Meerdere registraties tegelijk (bijvoorbeeld geplande uren van een maand overnemen). Eerst alles controleren, dan opslaan.
async function createEntries({ user, repo, body }) {
  perm.require(user, 'entries:write');
  const list = body && body.entries;
  if (!Array.isArray(list) || !list.length || list.length > 100) throw new HttpError(400, 'Geef 1 tot 100 registraties op.');
  const items = list.map((e) => v.parseEntry(e));
  const children = await repo.listChildren();
  const contractIds = new Set(children.flatMap((c) => c.contracts.map((k) => k.id)));
  const startDate = await repo.getStartDate();
  for (const e of items) {
    if (!contractIds.has(e.contractId)) throw new HttpError(400, 'Dat contract bestaat niet.');
    if (startDate && e.date < startDate) throw new HttpError(400, 'Vóór de begindatum van de gastouder kun je geen uren invullen.');
  }
  const saved = [];
  for (const data of items) {
    const entry = { id: `${data.date}_${newId()}`, ...data };
    await repo.saveEntry(entry);
    saved.push(entry);
  }
  return { status: 201, jsonBody: { entries: saved } };
}

// Registratie bewerken. Verandert de datum, dan krijgt de registratie een nieuw id (het id begint met de datum).
async function updateEntry({ user, repo, params, body }) {
  perm.require(user, 'entries:write');
  const id = v.parseEntryId(params.id);
  if (!(await repo.getEntry(id))) throw new HttpError(404, 'Niet gevonden.');
  const data = v.parseEntry(body);
  const children = await repo.listChildren();
  if (!children.some((c) => c.contracts.some((k) => k.id === data.contractId))) throw new HttpError(400, 'Dat contract bestaat niet.');
  const startDate = await repo.getStartDate();
  if (startDate && data.date < startDate) throw new HttpError(400, 'Vóór de begindatum van de gastouder kun je geen uren invullen.');
  const entry = { id: data.date === id.slice(0, 10) ? id : `${data.date}_${newId()}`, ...data };
  await repo.saveEntry(entry);
  if (entry.id !== id) await repo.deleteEntry(id);
  return { status: 200, jsonBody: entry };
}

async function deleteEntry({ user, repo, params }) {
  perm.require(user, 'entries:write');
  await repo.deleteEntry(v.parseEntryId(params.id));
  return { status: 204 };
}

// Instellingen: algemene tarieven en toegestane gebruikers.
// "fixedUsers" komen uit de app-setting ALLOWED_USERS en kunnen niet in de app worden verwijderd.
async function getSettings({ user, repo, env }) {
  perm.require(user, 'settings:read');
  const opening = (await repo.getOpening()) || v.DEFAULT_OPENING;
  const manage = perm.can(user, 'settings:write');   // wie mag toegang regelen, ziet de gebruikerslijsten en de technische info
  return { status: 200, jsonBody: { rates: await repo.getRates(), users: manage ? await msMembers(repo, user.instanceId, env) : [], fixedUsers: manage ? fixedUsers(env) : [], userNames: manage ? await namesOf(repo, [...fixedUsers(env), ...(await msMembers(repo, user.instanceId, env))]) : {}, me: user.email, opening, ownChildren: await repo.getOwnChildren(), vacations: await repo.getVacations(), sickDays: await repo.getSickDays(), ...(await careSettings(repo, user)), monthStatus: await monthStatusMap(repo), zeroRegs: await zeroRegMap(repo), hoursLogins: manage ? hoursLogins.publicView(await repo.getHoursLogins()) : [], holidays: await holidaySettings(repo), startDate: await repo.getStartDate(), firstEntry: await repo.firstEntryDate(), runtime: manage ? process.version : undefined } };
}

// Inloggegevens van de gastouder voor het urensysteem van een bureau (voor het later automatisch invullen van de uren). Alleen bij een bureau
// waarbij ze is aangesloten en waarvoor platformbeheer een urensysteem heeft ingesteld; verwijderen kan altijd. Het wachtwoord gaat versleuteld
// de opslag in en komt nooit terug: het antwoord bevat alleen de gebruikersnaam en of er een wachtwoord is.
async function putHoursLogin({ user, repo, body, env }) {
  perm.require(user, 'settings:write');
  const req = v.parseHoursLogin(body);
  const list = await repo.getHoursLogins(), old = list.find((l) => l.agencyId === req.agencyId);
  let next = list.filter((l) => l.agencyId !== req.agencyId);
  if (!req.remove) {
    const agency = (await repo.listAgencies()).find((a) => a.id === req.agencyId);
    const linked = (await repo.getAgencyLinks()).some((l) => l.agencyId === req.agencyId);
    if (!agency || !linked) throw new HttpError(400, 'Kies een gastouderbureau waarbij de gastouder is aangesloten.');
    if (!agency.hoursSystem) throw new HttpError(400, 'Voor dit gastouderbureau is geen urensysteem ingesteld; inloggegevens zijn hier niet nodig.');
    const password = req.password ? hoursLogins.seal(req.password, req.agencyId, env) : old && old.password;
    if (!password) throw new HttpError(400, 'Vul een wachtwoord in.');
    next = [...next, { agencyId: req.agencyId, username: req.username, password, updatedAt: new Date().toISOString(), updatedBy: user.email }];
  }
  if (old || !req.remove) await repo.setHoursLogins(next);
  return { status: 200, jsonBody: { hoursLogins: hoursLogins.publicView(next) } };
}

// Verbinding testen: de server logt met de opgeslagen gegevens in bij het urensysteem van het bureau en meldt alleen of dat lukt. De uitkomst
// wordt bij de inloggegevens bewaard (lastTest). Hoogstens één test per 30 seconden per bureau, zodat het account bij het bureau niet
// geblokkeerd raakt door te veel mislukte pogingen.
const HOURS_TEST_INTERVAL_MS = 30 * 1000;
async function testHoursLogin({ user, repo, body, env, now = new Date(), fetchImpl }) {
  perm.require(user, 'settings:write');
  const agencyId = body && typeof body.agencyId === 'string' ? body.agencyId : '';
  const login = (await repo.getHoursLogins()).find((l) => l.agencyId === agencyId);
  if (!login) throw new HttpError(404, 'Er zijn nog geen inloggegevens opgeslagen voor dit gastouderbureau.');
  const agency = (await repo.listAgencies()).find((a) => a.id === agencyId);
  if (!agency || agency.hoursSystem !== 'portabase') throw new HttpError(400, 'Voor dit gastouderbureau is geen urensysteem ingesteld dat de app kan testen.');
  if (!agency.hoursUrl) throw new HttpError(400, 'Voor dit gastouderbureau is nog geen URL van het urensysteem ingesteld (Admin → Gastouderbureaus).');
  if (login.lastTest && now - new Date(login.lastTest.at) < HOURS_TEST_INTERVAL_MS) throw new HttpError(429, 'Wacht een halve minuut voordat je opnieuw test.');
  let result;
  let password;
  try { password = hoursLogins.unseal(login.password, agencyId, env); } catch { password = null; }
  if (password === null) result = { ok: false, message: 'Het opgeslagen wachtwoord kan niet worden gelezen. Vul het wachtwoord opnieuw in.' };
  else {
    try {
      await portabase.login({ baseUrl: agency.hoursUrl, username: login.username, password, ...(fetchImpl ? { fetchImpl } : {}) });
      result = { ok: true, message: 'Inloggen bij het urensysteem is gelukt.' };
    } catch (e) {
      if (!(e instanceof portabase.PortabaseError)) throw e;
      result = { ok: false, message: e.code === 'credentials' ? `Inloggen mislukt: ${e.message}` : e.message };
    }
  }
  const lastTest = { at: now.toISOString(), ok: result.ok, message: result.message };
  const list = (await repo.getHoursLogins()).map((l) => (l.agencyId === agencyId ? { ...l, lastTest } : l));
  await repo.setHoursLogins(list);
  return { status: 200, jsonBody: { ...result, hoursLogins: hoursLogins.publicView(list) } };
}

// Vergelijken met Portabase (alleen lezen): logt in met de opgeslagen gegevens, zoekt per contractnummer de registratie van die maand op
// en legt de dagen en tijden naast de geschreven uren in de app. Er wordt niets in Portabase veranderd. Koppelen gaat op contractnummer
// (zoals in Portabase, bijvoorbeeld 2025.00051) en anders op de naam van het kind, alleen als precies één registratie past. Namen uit
// Portabase worden alleen getoond, niet bewaard.
const MAX_PORTABASE_READS = 25;
const blockKey = (b) => `${b.start}-${b.end}`;
const hoursOf = (days) => Object.values(days).flat().reduce((t, b) => t + (toMinutes(b.end) - toMinutes(b.start)) / 60, 0);
const toMinutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
// Inloggen bij het Portabase van een bureau met de opgeslagen gegevens (versleuteld bewaard; het wachtwoord wordt alleen hier ontsleuteld).
async function portabaseLogin({ repo, agencyId, env, now, fetchImpl }) {
  const agency = (await repo.listAgencies()).find((a) => a.id === agencyId);
  if (!agency || agency.hoursSystem !== 'portabase') throw new HttpError(400, 'Voor dit gastouderbureau is geen Portabase ingesteld.');
  if (!agency.hoursUrl) throw new HttpError(400, 'Voor dit gastouderbureau is nog geen URL van het urensysteem ingesteld (Admin → Gastouderbureaus).');
  const login = (await repo.getHoursLogins()).find((l) => l.agencyId === agencyId);
  if (!login) throw new HttpError(400, 'Vul eerst bij Instellingen de inloggegevens voor dit urensysteem in.');
  // Lukte inloggen de vorige keer niet, dan niet opnieuw proberen (anders raakt het account geblokkeerd): eerst de gegevens controleren.
  if (login.lastTest && !login.lastTest.ok && /mislukt/i.test(login.lastTest.message)) throw new HttpError(400, 'Inloggen bij het urensysteem lukte de vorige keer niet. Controleer de inloggegevens bij Instellingen en klik op Verbinding testen.');
  let password;
  try { password = hoursLogins.unseal(login.password, agencyId, env); } catch { throw new HttpError(400, 'Het opgeslagen wachtwoord kan niet worden gelezen. Vul het wachtwoord opnieuw in bij Instellingen.'); }
  try { return { agency, session: await portabase.openSession({ baseUrl: agency.hoursUrl, username: login.username, password, ...(fetchImpl ? { fetchImpl } : {}) }) }; }
  catch (e) {
    if (!(e instanceof portabase.PortabaseError)) throw e;
    const message = e.code === 'credentials' ? `Inloggen mislukt: ${e.message}` : e.message;
    if (e.code === 'credentials') await repo.setHoursLogins((await repo.getHoursLogins()).map((l) => (l.agencyId === agencyId ? { ...l, lastTest: { at: now.toISOString(), ok: false, message } } : l)));
    throw new HttpError(502, message);
  }
}

// Gedeeld door vergelijken en invullen: controleren, de app-uren verzamelen, inloggen en de registraties van de maand koppelen.
async function portabaseSetup({ user, repo, body, env, now, fetchImpl }) {
  perm.require(user, 'settings:write');
  const month = v.parseMonth(body && body.month);
  const agencyId = body && typeof body.agencyId === 'string' ? body.agencyId : '';

  // De app: contracten bij dit bureau die in deze maand lopen, met hun geschreven uren. Contracten met hetzelfde contractnummer (of zonder
  // nummer, van hetzelfde kind) horen bij één registratie in Portabase.
  const first = `${month}-01`, last = `${month}-31`;
  const startDate = await repo.getStartDate();
  const children = await repo.listChildren();
  const entries = (await repo.listEntriesOfMonth(month)).filter((e) => !startDate || e.date >= startDate);
  const app = new Map();
  // Contracten zonder gastouderbureau (het bureau is optioneel; de Excel-import zet het niet) worden overgeslagen: zonder bureau is niet
  // bekend in welk urensysteem ze horen. Ze komen wel als melding terug (noAgency), zodat het bureau bij Kinderen gekozen kan worden.
  const noAgency = new Set();
  for (const c of children) for (const k of c.contracts) {
    if ((k.start && k.start > last) || (k.end && k.end < first)) continue;
    if (!k.agencyId) { noAgency.add(c.name); continue; }
    if (k.agencyId !== agencyId) continue;
    const nr = String(k.number || '').trim();
    const key = nr ? `nr:${nr}` : `kind:${c.id}`;
    const cur = app.get(key) || { contractNumber: nr, childObj: c, days: {} };
    for (const e of entries) if (e.contractId === k.id) (cur.days[e.date] ||= []).push({ start: e.start, end: e.end });
    app.set(key, cur);
  }
  // 0-registratie (bewust 0 uren): alleen geldig zolang er voor dat kind geen uren zijn. Zonder 0-registratie wordt een lege registratie
  // niet ingevuld of verzonden, zodat vergeten uren niet als 0 uren bij de ouders terechtkomen.
  const zeros = new Set((await repo.listZeroRegs()).filter((z) => z.month === month).map((z) => z.childId));
  for (const a of app.values()) a.zero = zeros.has(a.childObj.id) && !Object.keys(a.days).length;

  const { session } = await portabaseLogin({ repo, agencyId, env, now, fetchImpl });
  // Koppelen: eerst op contractnummer; lukt dat niet, dan op de naam van het kind (alleen als precies één registratie past).
  let regs;
  try { regs = portabase.parseRegistrationList(await session.get('/mijn-uren/urenregistraties')).filter((r) => r.month === month); } catch (e) { portabaseFail(e); }
  const free = new Set(regs);
  const pairs = [];
  for (const a of app.values()) {
    const r = a.contractNumber && regs.find((x) => x.contractNumber === a.contractNumber && free.has(x));
    if (r) { free.delete(r); pairs.push({ a, r, by: 'nummer' }); } else pairs.push({ a, r: null });
  }
  for (const p of pairs.filter((x) => !x.r)) {
    const cands = [...free].filter((x) => portabase.sameChild(p.a.childObj, x.childName));
    if (cands.length === 1) { free.delete(cands[0]); p.r = cands[0]; p.by = 'naam'; } else if (cands.length > 1) p.ambiguous = cands;
  }
  const doubtful = new Set(pairs.flatMap((x) => x.ambiguous || []));   // staan al als 'mogelijk' bij een twijfelgeval
  for (const r of free) if (!doubtful.has(r)) pairs.push({ a: null, r });
  // Geen registratie in de lijst? Dan kan hij al verwerkt zijn (goedgekeurd door de ouder): die staan onder Verwerkte uren. Daar ook kijken,
  // zodat er niet nog een registratie wordt aangemaakt. Kan die pagina niet gelezen worden, dan gaat het zonder.
  if (pairs.some((x) => x.a && !x.r && !x.ambiguous)) {
    let done = [];
    try { done = portabase.parseRegistrationList(await session.get('/mijn-uren/urenregistraties/verwerkt')).filter((r) => r.month === month); } catch (e) { if (!(e instanceof portabase.PortabaseError)) throw e; }
    for (const p of pairs.filter((x) => x.a && !x.r && !x.ambiguous)) {
      const byNr = p.a.contractNumber && done.filter((r) => r.contractNumber === p.a.contractNumber);
      const cands = byNr && byNr.length ? byNr : done.filter((r) => portabase.sameChild(p.a.childObj, r.childName));
      if (cands.length === 1) { p.r = { ...cands[0], editable: false, processed: true }; p.by = byNr && byNr.length ? 'nummer' : 'naam'; done.splice(done.indexOf(cands[0]), 1); }
    }
  }
  // Nog geen registratie: het contract in Portabase opzoeken (scherm Nieuwe urenregistratie) om hem te kunnen aanmaken. Ook hier eerst op
  // contractnummer en anders op naam, alleen contracten die in deze maand lopen, en alleen als er precies één past.
  let create = null;
  if (pairs.some((x) => x.a && !x.r && !x.ambiguous)) {
    try { create = portabase.parseCreateForm(await session.get('/mijn-uren/urenregistraties/toevoegen')); } catch (e) { portabaseFail(e); }
    const used = new Set(pairs.filter((x) => x.r).map((x) => x.r.contractNumber));   // contracten die al een registratie hebben
    const running = create.contracts.filter((c) => (!c.start || c.start <= last) && (!c.end || c.end >= first) && !used.has(c.contractNumber));
    for (const p of pairs.filter((x) => x.a && !x.r && !x.ambiguous)) {
      const byNr = p.a.contractNumber && running.filter((c) => c.contractNumber === p.a.contractNumber);
      const cands = byNr && byNr.length ? byNr : running.filter((c) => portabase.sameChild(p.a.childObj, c.childName));
      if (cands.length === 1) { p.c = cands[0]; used.add(p.c.contractNumber); running.splice(running.indexOf(p.c), 1); }
    }
  }
  return { month, agencyId, session, pairs, create, noAgency: [...noAgency].sort((x, y) => x.localeCompare(y, 'nl')) };
}
const diffsOf = (appDays, pbDays) => {
  const out = [];
  for (const date of [...new Set([...Object.keys(appDays), ...Object.keys(pbDays)])].sort()) {
    const x = (appDays[date] || []).map(blockKey).sort(), y = (pbDays[date] || []).map(blockKey).sort();
    if (x.join() !== y.join()) out.push({ date, app: x, portabase: y });
  }
  return out;
};
const ZERO_NEEDED = 'Geen uren in de app voor deze maand. Was er geen opvang? Zet dan eerst de 0-registratie aan bij Overzicht.';
const portabaseFail = (e) => { if (e instanceof portabase.PortabaseError) throw new HttpError(502, e.message); throw e; };

async function comparePortabase(args) {
  const { month, agencyId, session, pairs, noAgency } = await portabaseSetup({ now: new Date(), ...args });
  const results = [], toSubmitted = [], toRejected = [];
  try {
    let reads = 0;
    for (const { a, r, by, ambiguous } of pairs) {
      const appDays = a ? a.days : {};
      const row = { contractNumber: r ? r.contractNumber : a.contractNumber || null, appContractNumber: a ? a.contractNumber || null : null, matchedBy: by || null,
        child: a ? a.childObj.name : (r.childName || null), appHours: a ? hoursOf(appDays) : null, portabaseHours: null, status: '', diffs: [],
        candidates: (ambiguous || []).map((x) => x.contractNumber), editable: !!(r && r.editable), zero: !!(a && a.zero) };
      if (!a) row.status = 'alleen-portabase';
      else if (ambiguous) row.status = 'twijfel';
      else if (!r) { row.status = 'ontbreekt'; row.diffs = diffsOf(appDays, {}); if (pairs.find((x) => x.a === a).c) { row.contractNumber = pairs.find((x) => x.a === a).c.contractNumber; row.creatable = true; } }
      else if (!r.editable) row.status = r.processed ? 'verwerkt' : 'verzonden';
      else if (++reads > MAX_PORTABASE_READS) row.status = 'overgeslagen';
      else {
        const reg = portabase.parseRegistration(await session.get(`/mijn-uren/urenregistraties/${r.id}/wijzigen`));
        row.portabaseHours = hoursOf(reg.days);
        row.diffs = diffsOf(appDays, reg.days);
        row.status = row.diffs.length ? 'verschil' : 'gelijk';
        // Afgekeurd door de ouder: de registratie is weer te wijzigen en de status in Portabase zegt het (zoals "Afgekeurd").
        row.portabaseStatus = reg.status || '';
        if (/afgekeur/i.test(reg.status || '')) { row.rejected = true; if (a) toRejected.push(a.childObj.id); }
      }
      // Al verzonden of verwerkt in Portabase: in de app de status 'Uren ingediend' zetten als er nog geen status is (nooit terug van 'betaald').
      if (a && (row.status === 'verzonden' || row.status === 'verwerkt')) toSubmitted.push(a.childObj.id);
      results.push(row);
    }
  } catch (e) { portabaseFail(e); }
  const statuses = await args.repo.listMonthStatuses();
  const stamp = new Date().toISOString();
  for (const childId of new Set(toSubmitted)) {
    if (!statuses.some((x) => x.childId === childId && x.month === month)) await args.repo.setMonthStatus(childId, month, 'ingediend', args.user.email, stamp);
  }
  // Afgekeurd: 'Uren ingediend' klopt niet meer, dus terug naar geen status ('betaald' blijft staan).
  for (const childId of new Set(toRejected)) {
    if (statuses.some((x) => x.childId === childId && x.month === month && x.status === 'ingediend')) await args.repo.setMonthStatus(childId, month, 'geen', args.user.email, stamp);
  }
  results.sort((x, y) => (x.child || '').localeCompare(y.child || '', 'nl') || String(x.contractNumber).localeCompare(String(y.contractNumber)));
  return { status: 200, jsonBody: { month, agencyId, results, noAgency, monthStatus: await monthStatusMap(args.repo) } };
}

// Invullen in Portabase: per gekozen registratie (contractnummer in Portabase) alle dagen van de maand gelijkmaken aan de app en opslaan,
// zoals Opslaan in Portabase doet (PUT met hours[<datum>][<i>][day|start|end|comment]). Wat alleen in Portabase stond, wordt overschreven;
// opmerkingen in Portabase blijven staan, notities uit de app gaan niet mee. Daarna wordt de registratie opnieuw gelezen ter controle.
// Alleen registraties die nog te wijzigen zijn; er wordt nooit verzonden.
async function fillPortabase(args) {
  const wanted = args.body && Array.isArray(args.body.contractNumbers) ? args.body.contractNumbers.filter((x) => typeof x === 'string').slice(0, MAX_PORTABASE_READS) : [];
  if (!wanted.length) throw new HttpError(400, 'Kies welke registraties je wilt invullen.');
  const { month, agencyId, session, pairs, create } = await portabaseSetup({ now: new Date(), ...args });
  const results = [];
  try {
    for (const nr of wanted) {
      const p = pairs.find((x) => x.a && !x.ambiguous && ((x.r && x.r.contractNumber === nr) || (!x.r && x.c && x.c.contractNumber === nr)));
      const row = { contractNumber: nr, child: p ? p.a.childObj.name : null, ok: false, message: '', created: false };
      results.push(row);
      if (!p) { row.message = 'Niet gevonden of niet eenduidig gekoppeld (vergelijk opnieuw).'; continue; }
      if (!Object.keys(p.a.days).length && !p.a.zero && !(p.r && !p.r.editable)) { row.message = ZERO_NEEDED; continue; }
      if (!p.r) {
        // Registratie aanmaken zoals Toevoegen in Portabase, en daarna in de lijst opzoeken.
        if (!create.form) throw new portabase.PortabaseError('unexpected', 'Het formulier om een registratie aan te maken is niet gevonden in Portabase.');
        const [y, m] = month.split('-').map(Number);
        await session.send(create.form.action, [['_token', create.form.token], ['year', String(y)], ['month', String(m)], ['contract_id', String(p.c.id)]]);
        p.r = portabase.parseRegistrationList(await session.get('/mijn-uren/urenregistraties')).find((x) => x.month === month && x.contractNumber === nr) || null;
        if (!p.r) { row.message = 'Aanmaken in Portabase is niet gelukt (de registratie staat niet in de lijst).'; continue; }
        row.created = true;
      }
      if (!p.r.editable) { row.message = 'Al verzonden in Portabase; wijzigen kan niet meer.'; continue; }
      const path = `/mijn-uren/urenregistraties/${p.r.id}/wijzigen`;
      const reg = portabase.parseRegistration(await session.get(path));
      if (!reg.form) throw new portabase.PortabaseError('unexpected', 'Het formulier om op te slaan is niet gevonden in Portabase.');
      const outside = Object.keys(p.a.days).filter((d) => !reg.dates.includes(d));
      if (outside.length) { row.message = `De app heeft uren op dagen die niet in deze registratie staan (${outside.join(', ')}); niets ingevuld.`; continue; }
      const fields = [['_method', 'PUT'], ['_token', reg.form.token]];
      for (const date of reg.dates) {
        const blocks = [...(p.a.days[date] || [])].sort((x, y) => x.start.localeCompare(y.start));
        const list = blocks.length ? blocks : [{ start: '', end: '' }];
        list.forEach((b, i) => {
          const key = `hours[${date}][${i}]`;
          fields.push([`${key}[day]`, date], [`${key}[start]`, b.start], [`${key}[end]`, b.end], [`${key}[comment]`, (reg.comments[date] || [])[i] || '']);
        });
      }
      await session.send(reg.form.action, fields);
      const after = portabase.parseRegistration(await session.get(path));
      const left = diffsOf(p.a.days, after.days);
      row.ok = !left.length;
      row.message = row.ok ? `${row.created ? 'Aangemaakt, ingevuld' : 'Ingevuld'} en opgeslagen in Portabase (niet verzonden).` : `Opgeslagen, maar ${left.length} ${left.length === 1 ? 'dag is' : 'dagen zijn'} nog anders dan in de app; kijk in Portabase.`;
    }
  } catch (e) { portabaseFail(e); }
  return { status: 200, jsonBody: { month, agencyId, results } };
}

// Verzenden naar de ouder (onomkeerbaar; de ouder krijgt een e-mail en de registratie is daarna niet meer te wijzigen), zoals het
// verzend-icoon en Doorgaan in Portabase. Alleen als de registratie vlak ervoor nog precies gelijk is aan de app. Daarna wordt in de lijst
// gecontroleerd dat hij niet meer te wijzigen is, en krijgt het kind in die maand de status 'Uren ingediend' (tenzij al 'betaald').
// --- Uitbetalingen uit Portabase (module Financieel plus): de lijst bij Financieel → Uitbetalingen, met per uitbetaling het
// betalingsnummer, de maand, de achternaam van de ouders en het bedrag. Helpt bij het koppelen van bankregels (het betalingsnummer staat
// vaak in de omschrijving van de bank). De uitbetalingsspecificaties (pdf) komen bij Documenten als de module Documenten aanstaat.
// Per keer beperkt (Azure Functions mogen niet te lang duren): wat niet lukt, gaat de volgende keer verder.
const PAYOUT_PAGES = 60, PAYOUT_FILES = 15;
const payoutFields = ['description', 'month', 'name', 'amount', 'status', 'invoice', 'invoiceDate', 'paidDate', 'downloadId'];
async function listPayouts({ user, repo }) {
  perm.requireModule(user, 'financieel');
  perm.require(user, 'costs:read');
  const list = (await repo.listPayouts()).sort((a, b) => String(b.month).localeCompare(String(a.month)) || b.number.localeCompare(a.number));
  const sync = {};
  for (const id of new Set(list.map((p) => p.agencyId))) sync[id] = await repo.getPayoutSync(id);
  return { status: 200, jsonBody: { payouts: list, sync } };
}
async function importPayouts({ user, repo, body, env, now = new Date(), fetchImpl, budgetMs = 25000 }) {
  perm.requireModule(user, 'financieel');
  perm.require(user, 'costs:write');
  const agencyId = body && typeof body.agencyId === 'string' ? body.agencyId : '';
  const auto = !!(body && body.auto);
  const prevSync = await repo.getPayoutSync(agencyId);
  if (auto && prevSync && prevSync.at && now - new Date(prevSync.at) < AUTO_HOURS * 3600000 && prevSync.complete && !prevSync.filesLeft) return { status: 200, jsonBody: { skipped: true } };
  const deadline = Date.now() + budgetMs;   // inclusief het inloggen
  const { agency, session } = await portabaseLogin({ repo, agencyId, env, now, fetchImpl });
  const known = new Map((await repo.listPayouts()).filter((p) => p.agencyId === agencyId).map((p) => [p.number, p]));
  // Vroeger werd een bestand dat geen pdf was voorgoed overgeslagen (docId 'geen'); nu telt dat als mislukt, zodat de knop het opnieuw probeert.
  for (const p of known.values()) if (p.docId === 'geen') { p.docId = null; p.fileError = 'geen pdf'; p.fileTries = 3; }
  // v 2: van vóór deze versie kan 'complete' te vroeg gezet zijn (paginering niet herkend); dan één keer alle pagina's opnieuw lezen.
  const sync = prevSync ? { v: 2, complete: !!prevSync.complete && prevSync.v === 2, nextPage: prevSync.complete ? 1 : prevSync.nextPage } : { v: 2, complete: false, nextPage: 1 };
  const changed = new Map();
  let added = 0, updated = 0, unread = 0, partial = false;
  const take = (list) => {
    let fresh = 0;
    for (const p of list) {
      const old = known.get(p.number);
      if (old && payoutFields.every((k) => old[k] === p[k])) continue;
      const next = { ...(old || {}), ...p, agencyId, docId: (old && old.docId) || null, at: (old && old.at) || now.toISOString() };
      if (old) updated++; else added++;
      fresh++;
      known.set(p.number, next); changed.set(p.number, next);
    }
    return fresh;
  };
  // Van nieuw naar oud. Al eens alles gelezen: stoppen bij de eerste pagina zonder iets nieuws. Nog niet: verder waar het de vorige keer bleef.
  try {
    for (let page = 1; page <= PAYOUT_PAGES;) {
      if (Date.now() > deadline) { partial = true; break; }
      const r = portabase.parsePayouts(await session.get(`/financieel/uitbetalingen?page=${page}`));
      const fresh = take(r.payouts);
      unread += r.unread;
      if (!r.payouts.length || page >= r.lastPage) { sync.complete = true; sync.nextPage = 1; break; }
      if (!sync.complete) sync.nextPage = Math.max(sync.nextPage || 1, page + 1);
      if (!fresh && sync.complete) break;
      page = !fresh && page + 1 < sync.nextPage ? sync.nextPage : page + 1;
    }
  } catch (e) {
    if (changed.size) await repo.savePayouts([...changed.values()]);
    await repo.setPayoutSync(agencyId, { ...sync, at: now.toISOString() });
    portabaseFail(e);
  }
  // Meteen bewaren, en hieronder na elk bestand: breekt Azure het verzoek af, dan gaat er niets verloren en komt er niets dubbel.
  if (changed.size) await repo.savePayouts([...changed.values()]);
  // De pdf's (nieuwste eerst), alleen met de module Documenten. Een document dat de gebruiker heeft verwijderd, komt niet terug.
  let files = 0, filesLeft = 0, noFile = 0;
  const failed = [];
  if (perm.hasModule(user, 'documenten') && perm.can(user, 'documents:write')) {
    noFile = [...known.values()].filter((p) => !p.downloadId && !p.docId).length;
    const fail = async (p, message) => {
      p.fileError = message; p.fileTries = (p.fileTries || 0) + 1;
      await repo.savePayouts([p]);
      failed.push({ title: `Uitbetaling ${p.number}`, message });
    };
    // Mislukt downloaden (fileError): met de hand opnieuw, automatisch na 3 keer niet meer.
    const todo = [...known.values()].filter((p) => p.downloadId && !p.docId && !(auto && p.fileTries >= 3)).sort((a, b) => Number(!!a.fileError) - Number(!!b.fileError) || b.number.localeCompare(a.number));
    for (const p of todo) {
      if (files >= PAYOUT_FILES || Date.now() > deadline - 2000) { filesLeft++; continue; }
      let file;
      try { file = await session.getFile(`/menu/overzicht/download?t=payment&id=${p.downloadId}`, { timeoutMs: Math.max(5000, Math.min(30000, deadline - Date.now())) }); }
      catch (e) {
        if (!(e instanceof portabase.PortabaseError)) throw e;
        await fail(p, e.message);
        continue;
      }
      if (!file.buf.length || file.buf.length > 10 * 1024 * 1024 || file.buf.subarray(0, 4).toString('latin1') !== '%PDF') { await fail(p, `geen pdf maar ${/html/i.test(file.contentType) ? 'een webpagina' : (file.contentType || 'iets onbekends')}`); continue; }
      const doc = { id: require('node:crypto').randomBytes(8).toString('hex'), title: `Uitbetaling ${p.number} ${p.description}`.slice(0, 120), category: 'uitbetaling', childId: null, agencyId, expires: null, period: p.month || null,
        note: `Uitbetalingsspecificatie uit Portabase (${agency.name}).`.slice(0, 500), fileName: `uitbetaling-${p.number}.pdf`, contentType: 'application/pdf', size: file.buf.length, by: user.email, at: now.toISOString(), ...(auto ? { unseen: true } : {}) };
      await repo.putDocumentFile(doc.id, file.buf, doc.contentType);
      await repo.saveDocument(doc);
      delete p.fileError; delete p.fileTries;
      p.docId = doc.id; await repo.savePayouts([p]); files++;
    }
  }
  await repo.setPayoutSync(agencyId, { ...sync, at: now.toISOString(), filesLeft });
  return { status: 200, jsonBody: { added, updated, total: known.size, files, filesLeft, noFile, unread, failed, partial, complete: !!sync.complete } };
}

// --- Downloads uit Portabase (module Documenten): /downloads met jaaroverzichten, kwalificaties (met Geldig tot als vervaldatum),
// algemene documenten van het bureau en formulieren. Alles komt bij Documenten, in een map per soort. Wat al is opgehaald (pdl:<bureau>)
// wordt niet opnieuw gehaald; een nieuwe versie (andere datum Laatste wijziging) komt erbij als nieuw document, de oude blijft staan.
// Een kwalificatie met een andere Geldig tot krijgt de nieuwe vervaldatum. Een document dat de gebruiker verwijdert, komt niet terug.
const DOWNLOAD_FILES = 15, AUTO_HOURS = 6;
const categoryOfDownload = (it) => {
  if (it.kind === 'jaaroverzicht') return 'jaaroverzicht';
  if (it.kind === 'formulier') return 'formulier';
  if (it.kind === 'algemeen') return 'bureau';
  const t = it.title.toLowerCase();
  if (/ehbo|eerste hulp/.test(t)) return 'ehbo';
  if (/risico/.test(t)) return 'ri';
  if (/\bvog\b|verklaring omtrent/.test(t)) return 'vog';
  if (/inspectie|ggd/.test(t)) return 'inspectie';
  return 'kwalificatie';
};
// Het soort bestand aan de eerste bytes (en voor Office-bestanden de extensie van de bestandsnaam); null als het geen bekend bestand is.
function fileExt(buf, name) {
  const docs = require('./documents');
  const named = (/\.([a-z0-9]{1,5})$/i.exec(name || '') || [])[1];
  const ext = named && named.toLowerCase();
  const starts = (bytes) => bytes.every((x, i) => buf[i] === x);
  if (starts(docs.MAGIC.pdf)) return 'pdf';
  if (starts(docs.MAGIC.png)) return 'png';
  if (starts(docs.MAGIC.jpg)) return 'jpg';
  if (starts([0x50, 0x4b])) return ext === 'xlsx' ? 'xlsx' : ext === 'docx' ? 'docx' : null;
  if (starts([0xd0, 0xcf, 0x11, 0xe0])) return ext === 'xls' ? 'xls' : ext === 'doc' ? 'doc' : null;
  return null;
}
async function importDownloads({ user, repo, body, env, now = new Date(), fetchImpl, budgetMs = 25000 }) {
  perm.requireModule(user, 'documenten');
  perm.require(user, 'documents:write');
  const docs = require('./documents');
  const agencyId = body && typeof body.agencyId === 'string' ? body.agencyId : '';
  const auto = !!(body && body.auto);
  const prev = await repo.getDownloadSync(agencyId);
  // Automatisch (na het openen van de app): hoogstens eens per AUTO_HOURS uur per bureau, en alleen als er al eens is opgehaald zonder fout.
  if (auto && prev && prev.at && now - new Date(prev.at) < AUTO_HOURS * 3600000 && !prev.left) return { status: 200, jsonBody: { skipped: true } };
  const deadline = Date.now() + budgetMs;   // inclusief het inloggen
  const { agency, session } = await portabaseLogin({ repo, agencyId, env, now, fetchImpl });
  let items;
  try { items = portabase.parseDownloads(await session.get('/downloads')); } catch (e) { portabaseFail(e); }
  const state = prev || { items: {} };
  // Vroeger werd iets dat geen bestand was voorgoed overgeslagen (docId 'geen'); nu telt dat als mislukt, zodat de knop het opnieuw probeert.
  for (const [key, st] of Object.entries(state.items)) if (st.docId === 'geen' && !st.error) state.items[key] = { ...st, docId: null, error: 'geen bestand', tries: 3 };
  const save = () => repo.setDownloadSync(agencyId, { ...state, at: now.toISOString(), left });
  let added = 0, updated = 0, notFile = 0, left = 0;
  const failed = [];
  // Eerder mislukte items achteraan, zodat een traag of kapot document de rest niet tegenhoudt.
  const order = [...items].sort((a, b) => Number(!!(state.items[a.key] && state.items[a.key].error)) - Number(!!(state.items[b.key] && state.items[b.key].error)));
  for (const it of order) {
    const st = state.items[it.key];
    // Eerder mislukt (st.error): met de hand opnieuw proberen; automatisch na 3 keer niet meer.
    if (st && st.version === it.version && !st.error) continue;
    if (st && st.error && auto && st.tries >= 3) { failed.push({ title: it.title, message: st.error }); continue; }
    // Kwalificatie met een andere Geldig tot: alleen de vervaldatum bijwerken (zelfde bestand in Portabase).
    if (st && !st.error && it.kind === 'kwalificatie') {
      const doc = st.docId && st.docId !== 'geen' ? await repo.getDocument(st.docId) : null;
      if (doc) { await repo.saveDocument({ ...doc, expires: it.expires }); updated++; }
      state.items[it.key] = { ...st, version: it.version };
      continue;
    }
    if (added >= DOWNLOAD_FILES || Date.now() > deadline - 2000) { left++; continue; }
    let file;
    try { file = await session.getFile(it.path, { timeoutMs: Math.max(5000, Math.min(30000, deadline - Date.now())) }); }
    catch (e) {
      if (!(e instanceof portabase.PortabaseError)) throw e;
      state.items[it.key] = { ...(st && !st.error ? st : {}), docId: st && !st.error ? st.docId : null, error: e.message, tries: ((st && st.tries) || 0) + 1, version: st && !st.error ? st.version : it.version, at: now.toISOString() };
      failed.push({ title: it.title, message: e.message });
      continue;
    }
    const ext = file.buf.length && file.buf.length <= docs.MAX_BYTES ? fileExt(file.buf, file.fileName || it.fileName) : null;
    if (!ext) {
      const message = `geen bestand maar ${/html/i.test(file.contentType) ? 'een webpagina' : (file.contentType || 'iets onbekends')}`;
      state.items[it.key] = { docId: null, error: message, tries: ((st && st.tries) || 0) + 1, version: it.version, at: now.toISOString() };
      notFile++; failed.push({ title: it.title, message });
      continue;
    }
    const base = (file.fileName || it.fileName || it.title).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/"\u0000-\u001f]/g, '_').trim().slice(0, 140) || 'document';
    const period = it.kind === 'jaaroverzicht' ? `${it.year}-12` : ((it.issued || it.changed || '').slice(0, 7) || null);
    const doc = { id: require('node:crypto').randomBytes(8).toString('hex'), title: it.title.slice(0, 120), category: categoryOfDownload(it), childId: null, agencyId,
      expires: it.kind === 'kwalificatie' ? it.expires : null, period,
      note: [it.note, st && st.docId && st.docId !== 'geen' ? `Nieuwe versie (${it.changed || 'gewijzigd'}).` : '', `Uit Portabase (${agency.name}).`].filter(Boolean).join(' ').slice(0, 500),
      fileName: `${base}.${ext}`, contentType: docs.TYPES[ext], size: file.buf.length, by: user.email, at: now.toISOString(), ...(auto ? { unseen: true } : {}) };
    await repo.putDocumentFile(doc.id, file.buf, doc.contentType);
    await repo.saveDocument(doc);
    state.items[it.key] = { docId: doc.id, version: it.version, at: now.toISOString() };
    added++;
    await save();   // na elk bestand: breekt Azure het verzoek af, dan komt er de volgende keer niets dubbel
  }
  await save();
  return { status: 200, jsonBody: { found: items.length, added, updated, notFile, left, failed } };
}

async function sendPortabase(args) {
  const wanted = args.body && Array.isArray(args.body.contractNumbers) ? args.body.contractNumbers.filter((x) => typeof x === 'string').slice(0, MAX_PORTABASE_READS) : [];
  if (!wanted.length) throw new HttpError(400, 'Kies welke registraties je wilt verzenden.');
  const now = args.now || new Date();
  const { month, agencyId, session, pairs } = await portabaseSetup({ ...args, now });
  const results = [];
  try {
    for (const nr of wanted) {
      const p = pairs.find((x) => x.a && x.r && !x.ambiguous && x.r.contractNumber === nr);
      const row = { contractNumber: nr, child: p ? p.a.childObj.name : null, ok: false, message: '' };
      results.push(row);
      if (!p) { row.message = 'Niet gevonden of niet eenduidig gekoppeld (vergelijk opnieuw).'; continue; }
      if (!p.r.editable) { row.message = 'Al verzonden in Portabase.'; continue; }
      if (!Object.keys(p.a.days).length && !p.a.zero) { row.message = ZERO_NEEDED; continue; }
      const reg = portabase.parseRegistration(await session.get(`/mijn-uren/urenregistraties/${p.r.id}/wijzigen`));
      if (diffsOf(p.a.days, reg.days).length) { row.message = 'Niet verzonden: Portabase is niet gelijk aan de app. Vul eerst in.'; continue; }
      await session.submitRegistration(p.r.id);
      const after = portabase.parseRegistrationList(await session.get('/mijn-uren/urenregistraties')).find((x) => x.id === p.r.id);
      if (after && after.editable) { row.message = 'Verzenden is niet gelukt: de registratie is in Portabase nog te wijzigen.'; continue; }
      row.ok = true;
      const cur = (await args.repo.listMonthStatuses()).find((x) => x.childId === p.a.childObj.id && x.month === month);
      if (!cur || cur.status !== 'betaald') await args.repo.setMonthStatus(p.a.childObj.id, month, 'ingediend', args.user.email, now.toISOString());
      row.message = 'Verzonden naar de ouder voor akkoord; status op Uren ingediend gezet.';
    }
  } catch (e) { portabaseFail(e); }
  return { status: 200, jsonBody: { month, agencyId, results, monthStatus: await monthStatusMap(args.repo) } };
}

// Nieuwe organisaties moeten eerst een gastouderbureau kiezen (onboarding) voordat er kinderen bij kunnen. Bestaande organisaties zijn daarvan vrijgesteld.
async function agencyRequired(repo, user) {
  const org = user && user.instanceId ? await repo.getOrganisation(user.instanceId) : null;
  return !!(org && org.needsAgency && !(await repo.getAgencyLinks()).length);
}

// Algemene tarieven per soort opvang: alleen voor soorten die beschikbaar zijn (een bestaand tarief mag blijven).
async function putRates({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const rates = v.parseRates(body && body.rates, newId);
  const { enabledTypes } = await careState(repo);
  const old = new Map((await repo.getRates()).map((r) => [r.id, r]));
  const bad = rates.find((r) => !enabledTypes.includes(r.type) && !(old.get(r.id) && (old.get(r.id).type || 'gastouder') === r.type));
  if (bad) throw new HttpError(400, `Opvang van het type ${bad.type} is niet beschikbaar: geen van je gastouderbureaus doet dat, of je hebt het uitgezet bij Instellingen.`);
  await repo.setRates(rates);
  return { status: 200, jsonBody: { rates } };
}

// Soorten opvang die de gastouder doet (aanvinken); alleen soorten die minstens één van haar gastouderbureaus doet.
async function putCareTypes({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const types = v.parseTypes(body && body.careTypes);
  const state = await careState(repo);
  if (types.some((t) => !state.availableTypes.includes(t))) throw new HttpError(400, 'Geen van je gastouderbureaus doet die soort opvang.');
  await repo.setCareTypes(types);
  return { status: 200, jsonBody: await careSettings(repo) };
}

// Tarieven per gastouderbureau (en soort): alleen voor bureaus waarbij de gastouder is aangesloten, soorten die dat bureau doet en die beschikbaar zijn.
async function putAgencyRates({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const rates = v.parseAgencyRates(body && body.agencyRates, newId);
  const state = await careState(repo), byId = new Map(state.agencies.map((a) => [a.id, a])), linked = new Set(state.links.map((l) => l.agencyId));
  const old = new Map((await repo.getAgencyRates()).map((r) => [r.id, r]));
  for (const r of rates) {
    const unchanged = old.get(r.id) && old.get(r.id).agencyId === r.agencyId && old.get(r.id).type === r.type;
    if (!linked.has(r.agencyId) && !unchanged) throw new HttpError(400, 'Kies een gastouderbureau waarbij de gastouder is aangesloten.');
    if (!typesOf(byId.get(r.agencyId)).includes(r.type) && !unchanged) throw new HttpError(400, `Dit gastouderbureau doet geen ${r.type}.`);
    if (!state.enabledTypes.includes(r.type) && !unchanged) throw new HttpError(400, `Opvang van het type ${r.type} is niet beschikbaar.`);
  }
  await repo.setAgencyRates(rates);
  return { status: 200, jsonBody: { agencyRates: rates } };
}

// Alles over soorten opvang en aansluitingen voor in de instellingen.
async function careSettings(repo, user) {
  const s = await careState(repo);
  return { agencies: s.agencies, agencyIds: await repo.getAgencyIds(), agencyLinks: s.links, agencyWarnings: warningsOf(s.links, s.agencies), agencyLimit: LIMIT,
    careTypes: s.careTypes, availableTypes: s.availableTypes, enabledTypes: s.enabledTypes, agencyRates: await repo.getAgencyRates(), agencyRequired: await agencyRequired(repo, user) };
}

// Bij welke gastouderbureaus is deze gastouder aangesloten? Alleen bureaus uit de gedeelde lijst; een niet-actief bureau kan alleen blijven staan.
// Per aansluiting een periode (van en t/m, leeg = open). De uitkomst bevat ook de periodes waarin er meer dan het maximum aan bureaus tegelijk is
// (een waarschuwing, geen weigering: er zijn uitzonderingen, zie agency-links.js).
async function putAgencyLinks({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const links = body && body.links !== undefined ? v.parseAgencyLinks(body.links) : v.parseAgencyIds(body && body.agencyIds).map((agencyId) => ({ agencyId, from: null, to: null }));
  const known = new Map((await repo.listAgencies()).map((a) => [a.id, a]));
  const overlap = selfOverlap(links);
  if (overlap) {
    const nl = (d) => (d ? d.split('-').reverse().join('-') : null), span = (p) => `${p.from ? `vanaf ${nl(p.from)}` : 'sinds het begin'} ${p.to ? `t/m ${nl(p.to)}` : '(doorlopend)'}`;
    throw new HttpError(400, `${(known.get(overlap.agencyId) || {}).name || 'Dit bureau'} heeft overlappende periodes (${span(overlap.a)} en ${span(overlap.b)}). Eén bureau kan niet twee keer tegelijk worden aangesloten; pas de datums aan of verwijder een aansluiting.`);
  }
  const current = new Set((await repo.getAgencyLinks()).map((l) => l.agencyId));
  if (links.some((l) => !known.has(l.agencyId) || (!known.get(l.agencyId).active && !current.has(l.agencyId)))) throw new HttpError(400, 'Dat gastouderbureau bestaat niet of is niet meer actief.');
  await repo.setAgencyLinks(links);
  const agencyIds = [...new Set(links.map((l) => l.agencyId))];
  await repo.setAgencyIds(agencyIds);   // contracten mogen kiezen uit alle bureaus waarbij de gastouder (ooit) is aangesloten
  return { status: 200, jsonBody: await careSettings(repo, user) };
}

async function putOwnChildren({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const ownChildren = v.parseOwnChildren(body && body.ownChildren, newId);
  await repo.setOwnChildren(ownChildren);
  return { status: 200, jsonBody: { ownChildren } };
}

// Status van de uren van een kind in een maand (geen status, uren ingediend, betaald), ter voorbereiding op een koppeling met de software van het bureau.
// Dat mag iedereen die uren invult. De status verandert niets aan de uren zelf; de app waarschuwt alleen als je uren wijzigt van een maand die al is ingediend.
async function putMonthStatus({ user, repo, body, now = new Date() }) {
  perm.require(user, 'entries:write');
  const s = v.parseMonthStatus(body);
  if (!(await repo.getChild(s.childId))) throw new HttpError(404, 'Kind niet gevonden.');
  await repo.setMonthStatus(s.childId, s.month, s.status, user.email, now.toISOString());
  return { status: 200, jsonBody: { monthStatus: await monthStatusMap(repo) } };
}
// 0-registratie: een kind met een lopend contract heeft in een maand bewust 0 uren (geen opvang; de ouders betalen alleen de bureaukosten).
// Zo telt het kind als actief en kan de lege registratie naar het urensysteem (Portabase). Mag iedereen die uren invult, net als de status.
// Aanzetten kan alleen als er die maand een contract loopt en er nog geen uren geschreven zijn; uitzetten kan altijd.
async function putZeroReg({ user, repo, body, now = new Date() }) {
  perm.require(user, 'entries:write');
  const z = v.parseZeroReg(body);
  const child = await repo.getChild(z.childId);
  if (!child) throw new HttpError(404, 'Kind niet gevonden.');
  if (z.zero) {
    const first = `${z.month}-01`, last = `${z.month}-31`;
    if (!child.contracts.some((k) => !(k.start && k.start > last) && !(k.end && k.end < first))) throw new HttpError(400, 'Dit kind heeft in deze maand geen lopend contract; een 0-registratie is dan niet nodig.');
    const startDate = await repo.getStartDate();
    const ids = new Set(child.contracts.map((k) => k.id));
    if ((await repo.listEntriesOfMonth(z.month)).some((e) => ids.has(e.contractId) && (!startDate || e.date >= startDate))) throw new HttpError(400, 'Voor dit kind zijn in deze maand al uren geschreven. Een 0-registratie kan alleen zonder uren.');
  }
  await repo.setZeroReg(z.childId, z.month, z.zero, user.email, now.toISOString());
  return { status: 200, jsonBody: { zeroRegs: await zeroRegMap(repo) } };
}
const zeroRegMap = async (repo) => {
  const rows = await repo.listZeroRegs(), names = new Map();
  for (const email of new Set(rows.map((r) => r.by).filter(Boolean))) names.set(email, await displayNameOf(repo, email));
  return Object.fromEntries(rows.map((r) => [`${r.childId}|${r.month}`, { by: r.by, byName: names.get(r.by) || '', at: r.at }]));
};
const monthStatusMap = async (repo) => {
  const rows = await repo.listMonthStatuses(), names = new Map();
  for (const email of new Set(rows.map((r) => r.by).filter(Boolean))) names.set(email, await displayNameOf(repo, email));
  return Object.fromEntries(rows.map((r) => [`${r.childId}|${r.month}`, { status: r.status, by: r.by, byName: names.get(r.by) || '', at: r.at }]));
};

// Feestdagen die als gesloten gelden, met uitzonderingen per datum (open ondanks de feestdag). Zonder eigen keuze geldt de standaardlijst.
const holidaySettings = async (repo) => (await repo.getHolidays()) || { closed: v.HOLIDAYS_DEFAULT, openDates: [] };
async function putHolidays({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const h = v.parseHolidaySettings(body);
  await repo.setHolidays(h);
  return { status: 200, jsonBody: { holidays: h } };
}

// De gastouder ziek melden voor één dag (of dat ongedaan maken). Dat mag iedereen die uren invult, dus ook een gebruiker.
const MAX_SICK_DAYS = 1000;   // de lijst staat in één rij (maximaal 32.000 tekens)
async function putSickDay({ user, repo, body }) {
  perm.require(user, 'entries:write');
  const { date, sick } = v.parseSickDay(body);
  const startDate = await repo.getStartDate();
  if (sick && startDate && date < startDate) throw new HttpError(400, 'Vóór de begindatum van de gastouder kun je niet ziek melden.');
  const current = await repo.getSickDays();
  const set = new Set(current);
  if (sick) set.add(date); else set.delete(date);
  if (set.size > MAX_SICK_DAYS) throw new HttpError(400, `Er kunnen maximaal ${MAX_SICK_DAYS} ziekmeldingen worden bewaard.`);
  const sickDays = [...set].sort();
  if (sickDays.length !== current.length || sickDays.some((d, i) => d !== current[i])) await repo.setSickDays(sickDays);
  return { status: 200, jsonBody: { sickDays } };
}

async function putStartDate({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const startDate = v.parseStartDate(body && body.startDate);
  await repo.setStartDate(startDate);
  return { status: 200, jsonBody: { startDate } };
}

async function putVacations({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const vacations = v.parseVacations(body && body.vacations, newId);
  await repo.setVacations(vacations);
  return { status: 200, jsonBody: { vacations } };
}

async function putOpening({ user, repo, body }) {
  perm.require(user, 'settings:write');
  const opening = v.parseOpening(body);
  await repo.setOpening(opening);
  return { status: 200, jsonBody: { opening } };
}

// Microsoft-gebruikers van een organisatie: leden zonder lokaal account (die staan bij Lokale accounts) en niet de vaste beheerders.
async function msMembers(repo, orgId, env) {
  const fixed = fixedUsers(env), out = [];
  for (const m of await repo.listMembersOf(orgId)) if (!fixed.includes(m.email) && !(await repo.getAccount(m.email))) out.push(m.email);
  return out;
}

async function putUsers({ user, repo, env, body, now = new Date() }) {
  perm.require(user, 'settings:write');
  const fixed = fixedUsers(env);
  const users = v.parseUsers(body && body.users).filter((e) => !fixed.includes(e));
  if (!user.fixed && !users.includes(user.email) && !(await repo.getAccount(user.email))) throw new HttpError(400, 'Je kunt jezelf niet verwijderen.');
  const current = await msMembers(repo, user.instanceId, env);
  const names = body && body.names && typeof body.names === 'object' ? body.names : {};   // optioneel { adres: naam } voor nieuwe gebruikers
  for (const email of Object.keys(names)) v.parseDisplayName(names[email]);   // eerst alles controleren
  for (const email of users) {
    if (!(await repo.getMembership(user.instanceId, email))) await repo.saveMembership({ orgId: user.instanceId, email, role: 'beheerder', createdAt: now.toISOString(), source: 'toegestane gebruiker' });
    const given = Object.keys(names).find((k) => k.trim().toLowerCase() === email);
    if (given) await presetName(repo, email, names[given]);
  }
  for (const email of current) if (!users.includes(email)) await repo.deleteMembership(user.instanceId, email);
  await repo.setUsers(users);   // ook in de oude lijst, zodat terugdraaien naar de vorige versie dezelfde toegang geeft
  return { status: 200, jsonBody: { users, userNames: await namesOf(repo, [...fixed, ...users]) } };
}
const namesOf = async (repo, emails) => { const out = {}; for (const e of emails) { const n = await displayNameOf(repo, e); if (n) out[e] = n; } return out; };

// --- Lokale accounts: inloggen, uitloggen, wachtwoord wijzigen en (voor beheerders) accountbeheer ---
// Wachtwoorden staan nooit leesbaar in de opslag (alleen scrypt-hashes) en sessiesleutels alleen als SHA-256.

const MAX_FAILED = 5;   // na elke 5 mislukte pogingen een blokkade van 15 minuten, steeds twee keer zo lang (max. een dag)
const lockMinutes = (count) => Math.min(15 * 2 ** (Math.floor(count / MAX_FAILED) - 1), 24 * 60);
const throttleKey = (email) => P.hashToken(`login:${email}`);
const toAccount = (e) => ({ email: e.rowKey, name: e.name, role: e.role, instanceId: e.instanceId, passwordHash: e.passwordHash, mustChange: e.mustChange, createdAt: e.createdAt, lastLogin: e.lastLogin,
  totpSecret: e.totpSecret, totpPending: e.totpPending, totpLastStep: e.totpLastStep, recoveryCodes: e.recoveryCodes, platformAdmin: e.platformAdmin });
const publicAccount = ({ email, name, role, instanceId, mustChange, createdAt, lastLogin, totpSecret }) => ({ email, name, role, instanceId, mustChange: !!mustChange, totp: !!totpSecret, createdAt, lastLogin: lastLogin || null });

async function checkThrottle(repo, key, now) {
  const t = await repo.getThrottle(key);
  if (t && t.lockedUntil && t.lockedUntil > now.toISOString()) throw new HttpError(429, 'Te veel mislukte pogingen. Probeer het later opnieuw.');
  return t;
}
async function recordFailure(repo, key, t, now) {
  const count = (t ? Number(t.count) : 0) + 1;
  const lockedUntil = count % MAX_FAILED === 0 ? new Date(now.getTime() + lockMinutes(count) * 60000).toISOString() : '';
  await repo.setThrottle(key, { count, lockedUntil });
}

async function login({ repo, body, env, now = new Date() }) {
  const raw = String((body && body.email) ?? '').trim().toLowerCase().slice(0, 200);
  const password = typeof (body && body.password) === 'string' ? body.password.slice(0, 1024) : '';
  let email = '';
  try { email = v.parseAccountEmail(raw); } catch { /* geen geldig adres: telt als onbekend account */ }
  const key = throttleKey(raw);
  const throttle = await checkThrottle(repo, key, now);
  const entity = email ? await repo.getAccount(email) : null;
  // Ook bij een onbekend adres rekenen we een hash uit, zodat de duur niet verraadt of een account bestaat.
  const ok = entity ? await P.verifyPassword(password, entity.passwordHash) : (await P.verifyPassword(password, await P.dummyHash()), false);
  if (!ok) {
    await recordFailure(repo, key, throttle, now);
    throw new HttpError(401, 'E-mailadres of wachtwoord klopt niet.');
  }
  if (entity.totpSecret) {
    // Wachtwoord klopt, maar er is nog een code nodig. De teller wordt pas na de tweede stap gewist.
    return { status: 200, jsonBody: { mfaRequired: true, ticket: T.makeTicket(email, now, env) } };
  }
  await repo.clearThrottle(key);
  return startSession(repo, entity, now);
}

async function startSession(repo, entity, now) {
  const email = entity.rowKey;
  const token = P.newToken();
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86400000).toISOString();
  await repo.createSession(P.hashToken(token), { email, createdAt: now.toISOString(), expiresAt });
  await repo.saveAccount({ ...toAccount(entity), lastLogin: now.toISOString() });
  try { await repo.purgeExpiredSessions(now.toISOString()); } catch { /* opruimen mag falen */ }
  return { status: 200, jsonBody: { email, name: entity.name || email, mustChange: !!entity.mustChange }, cookies: [sessionCookie(token)] };
}

// Controleert een code uit de authenticator-app of een herstelcode. Geeft de bij te werken velden terug, of null.
function checkSecondFactor(entity, input, now, env) {
  const secret = T.decrypt(entity.totpSecret, env);
  const step = T.verify(secret, input, now, entity.totpLastStep);
  if (step) return { totpLastStep: step };
  const hash = T.hashRecovery(input);
  const codes = JSON.parse(entity.recoveryCodes || '[]');
  if (T.normalizeRecovery(input).length === 10 && codes.includes(hash)) return { recoveryCodes: JSON.stringify(codes.filter((c) => c !== hash)), usedRecovery: true };
  return null;
}

async function loginMfa({ repo, body, env, now = new Date() }) {
  const email = T.readTicket(body && body.ticket, now, env);
  if (!email) throw new HttpError(401, 'Inloggen is verlopen. Log opnieuw in.');
  const key = throttleKey(email);
  const throttle = await checkThrottle(repo, key, now);
  const entity = await repo.getAccount(email);
  const patch = entity && entity.totpSecret ? checkSecondFactor(entity, body && body.code, now, env) : null;
  if (!patch) {
    await recordFailure(repo, key, throttle, now);
    throw new HttpError(401, 'De code klopt niet.');
  }
  const { usedRecovery, ...fields } = patch;
  const updated = { ...entity, ...fields };
  await repo.saveAccount({ ...toAccount(updated), ...fields });
  await repo.clearThrottle(key);
  const res = await startSession(repo, updated, now);
  if (usedRecovery) res.jsonBody.recoveryCodesLeft = JSON.parse(updated.recoveryCodes).length;
  return res;
}

// Tweestapsverificatie instellen: eerst geheim aanmaken (wachtwoord nodig), dan met een eerste code bevestigen.
async function confirmPassword(user, repo, password, now) {
  if (user.kind !== 'local') throw new HttpError(400, 'Alleen lokale accounts hebben tweestapsverificatie in deze app.');
  const key = throttleKey(user.email);
  const throttle = await checkThrottle(repo, key, now);
  const entity = await repo.getAccount(user.email);
  if (!(await P.verifyPassword(typeof password === 'string' ? password : '', entity.passwordHash))) {
    await recordFailure(repo, key, throttle, now);
    throw new HttpError(400, 'Het wachtwoord klopt niet.');
  }
  return entity;
}

async function totpStart({ user, repo, env, body, now = new Date() }) {
  const entity = await confirmPassword(user, repo, body && body.password, now);
  if (entity.totpSecret) throw new HttpError(409, 'Tweestapsverificatie staat al aan.');
  const secret = T.newSecret();
  await repo.saveAccount({ ...toAccount(entity), totpPending: T.encrypt(secret, env) });
  return { status: 200, jsonBody: { secret, uri: T.otpauthUri(secret, user.email) } };
}

async function totpEnable({ user, repo, env, body, now = new Date() }) {
  if (user.kind !== 'local') throw new HttpError(400, 'Alleen lokale accounts hebben tweestapsverificatie in deze app.');
  const key = throttleKey(user.email);
  const throttle = await checkThrottle(repo, key, now);
  const entity = await repo.getAccount(user.email);
  if (!entity.totpPending) throw new HttpError(400, 'Begin opnieuw met instellen.');
  const secret = T.decrypt(entity.totpPending, env);
  const step = T.verify(secret, body && body.code, now, 0);
  if (!step) {
    await recordFailure(repo, key, throttle, now);
    throw new HttpError(400, 'De code klopt niet. Controleer de klok van je telefoon en probeer het opnieuw.');
  }
  const recoveryCodes = Array.from({ length: 8 }, () => T.newRecoveryCode());
  await repo.saveAccount({ ...toAccount(entity), totpSecret: T.encrypt(secret, env), totpPending: '', totpLastStep: step, recoveryCodes: JSON.stringify(recoveryCodes.map(T.hashRecovery)) });
  await repo.clearThrottle(key);
  return { status: 200, jsonBody: { recoveryCodes } };
}

async function totpDisable({ user, repo, env, body, now = new Date() }) {
  const entity = await confirmPassword(user, repo, body && body.password, now);
  if (!entity.totpSecret) throw new HttpError(400, 'Tweestapsverificatie staat niet aan.');
  if (!checkSecondFactor(entity, body && body.code, now, env)) {
    const key = throttleKey(user.email);
    await recordFailure(repo, key, await repo.getThrottle(key), now);
    throw new HttpError(400, 'De code klopt niet.');
  }
  await repo.saveAccount({ ...toAccount(entity), totpSecret: '', totpPending: '', totpLastStep: 0, recoveryCodes: '[]' });
  return { status: 200, jsonBody: { ok: true } };
}

async function logout({ repo, headers }) {
  const token = sessionToken(headers);
  if (token) await repo.deleteSession(P.hashToken(token));
  return { status: 200, jsonBody: { ok: true }, cookies: [expiredCookie()] };
}

const THEMES = ['light', 'dark', 'auto'];
// Voorkeuren van de ingelogde persoon (nu het thema: licht, donker of automatisch naar het besturingssysteem; standaard automatisch).
// Eigen voorkeuren (per persoon, los van de organisatie): thema en naam. Wat niet wordt meegestuurd, blijft staan.
async function putPrefs({ user, repo, body }) {
  const b = body || {};
  if (b.theme === undefined && b.name === undefined) throw new HttpError(400, 'Geef een thema of een naam op.');
  if (b.theme !== undefined && !THEMES.includes(b.theme)) throw new HttpError(400, 'Kies een thema: licht, donker of automatisch.');
  const old = await repo.getUserPrefs(user.email);
  const next = { ...old, ...(b.theme !== undefined ? { theme: b.theme } : {}), ...(b.name !== undefined ? { name: v.parseDisplayName(b.name) } : {}) };
  await repo.setUserPrefs(user.email, next);
  return { status: 200, jsonBody: { prefs: { theme: THEMES.includes(next.theme) ? next.theme : 'auto', name: next.name || '' } } };
}


async function me({ user, repo }) {
  let prefs = repo ? await repo.getUserPrefs(user.email) : {};
  // Nog geen naam: voorvullen met de naam uit het Microsoft-account of het lokale account (alleen de eerste keer; daarna past de persoon hem zelf aan).
  if (repo && prefs.name === undefined) {
    const name = user.claimName || (await displayNameOf(repo, user.email));
    if (name) { prefs = { ...prefs, name }; await repo.setUserPrefs(user.email, prefs); }
  }
  return { status: 200, jsonBody: { prefs: { theme: THEMES.includes(prefs.theme) ? prefs.theme : 'auto', name: prefs.name || '' }, kind: user.kind, email: user.email, name: user.name, role: user.role, platformAdmin: !!user.platformAdmin,
    organisation: user.organisation, organisations: user.organisations || [], modules: user.modules || [],
    permissions: perm.permissionsFor(user), assignableRoles: perm.assignableRoles(user.role), mustChange: user.mustChange, totp: !!user.totp } };
}

async function changePassword({ user, repo, body, now = new Date() }) {
  if (user.kind !== 'local') throw new HttpError(400, 'Alleen lokale accounts hebben een wachtwoord in deze app.');
  const key = throttleKey(user.email);
  const throttle = await checkThrottle(repo, key, now);   // dezelfde teller als bij inloggen: ook hier kun je niet eindeloos gokken
  const entity = await repo.getAccount(user.email);
  const current = typeof (body && body.current) === 'string' ? body.current : '';
  if (!(await P.verifyPassword(current, entity.passwordHash))) {
    await recordFailure(repo, key, throttle, now);
    throw new HttpError(400, 'Het huidige wachtwoord klopt niet.');
  }
  const next = body.next;
  const problem = P.validatePassword(next, { email: user.email });
  if (problem) throw new HttpError(400, problem);
  if (next === current) throw new HttpError(400, 'Kies een ander wachtwoord dan het huidige.');
  await repo.saveAccount({ ...toAccount(entity), passwordHash: await P.hashPassword(next), mustChange: false });
  await repo.deleteResetTokensOf(user.email);   // een openstaande welkomst- of resetlink is dan niet meer nodig
  await repo.deleteSessionsOf(user.email, user.sessionHash);   // andere sessies (andere apparaten) vervallen
  await repo.clearThrottle(key);
  return { status: 200, jsonBody: { ok: true } };
}

// --- Wachtwoord vergeten en welkomstmail (lokale accounts), via een link per mail (zie links.js). Werkt alleen als mail is ingesteld.
// Het antwoord op "Wachtwoord vergeten?" is altijd hetzelfde, zodat niemand kan uitproberen welke adressen een account hebben.
async function passwordResetInfo({ env }) {
  return { status: 200, jsonBody: { available: links.linkAvailable(env) } };
}
async function forgotPassword({ repo, body, env, now = new Date(), sendMailImpl }) {
  if (!links.linkAvailable(env)) throw new HttpError(503, 'Wachtwoord vergeten is nog niet beschikbaar. Vraag je beheerder om een nieuw tijdelijk wachtwoord.');
  const email = String((body && body.email) ?? '').trim().toLowerCase();
  const answer = { status: 200, jsonBody: { ok: true, message: `Als dit adres bij een account hoort, is er een mail met een link verstuurd. De link is ${links.KINDS.reset.valid} geldig. Kijk ook bij ongewenste mail.` } };
  if (!email || email.length > 254 || !email.includes('@')) return answer;
  if (!(await repo.getAccount(email))) return answer;
  if (!(await links.passGate(repo, email, now))) return answer;   // net nog een mail gestuurd
  await links.sendLink({ repo, env, email, kind: 'reset', now, sendMailImpl });
  return answer;
}
// Wat voor link is dit? Zodat de pagina meteen het goede formulier toont: wachtwoord kiezen, of (verlopen) een nieuwe link aanvragen.
async function checkLink({ repo, body, now = new Date() }) {
  const token = String((body && body.token) ?? '');
  const rec = token && token.length <= 100 ? await repo.getResetToken(P.hashToken(token)) : null;
  if (!rec || !(await repo.getAccount(rec.email))) return { status: 200, jsonBody: { state: 'onbekend' } };
  return { status: 200, jsonBody: { state: new Date(rec.expiresAt) > now ? 'geldig' : 'verlopen', kind: links.kindOf(rec) } };
}
// Een verlopen (of nog geldige) link vernieuwen: alleen als het opgegeven e-mailadres bij de link hoort. Er komt een nieuwe mail van dezelfde
// soort (welkomstmail of resetmail); de oude link werkt daarna niet meer.
async function renewLink({ repo, body, env, now = new Date(), sendMailImpl }) {
  if (!links.linkAvailable(env)) throw new HttpError(503, 'Mail is niet beschikbaar. Vraag je beheerder om een tijdelijk wachtwoord.');
  const token = String((body && body.token) ?? '');
  const email = String((body && body.email) ?? '').trim().toLowerCase();
  const rec = token && token.length <= 100 ? await repo.getResetToken(P.hashToken(token)) : null;
  if (!rec || !(await repo.getAccount(rec.email))) throw new HttpError(400, 'Deze link is al gebruikt of bestaat niet meer. Gebruik "Wachtwoord vergeten?" op het inlogscherm.');
  if (!email || email !== rec.email) throw new HttpError(400, 'Dit e-mailadres hoort niet bij deze link.');
  if (!(await links.passGate(repo, email, now))) throw new HttpError(429, 'Er is net al een mail gestuurd. Wacht een paar minuten en kijk ook bij ongewenste mail.');
  const kind = links.kindOf(rec);
  if (!(await links.sendLink({ repo, env, email, kind, now, sendMailImpl }))) throw new HttpError(502, 'De mail kon niet worden verstuurd. Probeer het later nog eens.');
  return { status: 200, jsonBody: { ok: true, message: `Er is een nieuwe mail met een link verstuurd. De link is ${links.KINDS[kind].valid} geldig. Kijk ook bij ongewenste mail.` } };
}
async function resetPassword({ repo, body, now = new Date() }) {
  const token = String((body && body.token) ?? '');
  const gone = () => new HttpError(400, 'Deze link is al gebruikt of bestaat niet meer. Gebruik "Wachtwoord vergeten?" op het inlogscherm.');
  if (!token || token.length > 100) throw gone();
  const rec = await repo.getResetToken(P.hashToken(token));
  if (!rec) throw gone();
  const entity = await repo.getAccount(rec.email);
  if (!entity) throw gone();
  if (new Date(rec.expiresAt) <= now) throw new HttpError(400, 'Deze link is verlopen. Vraag hieronder met je e-mailadres een nieuwe aan.', { code: 'link_expired' });
  const problem = P.validatePassword(body && body.password, { email: rec.email });
  if (problem) throw new HttpError(400, problem);   // de link blijft dan geldig, zodat je het opnieuw kunt proberen
  await repo.saveAccount({ ...toAccount(entity), passwordHash: await P.hashPassword(body.password), mustChange: false });   // 2FA blijft staan
  await repo.deleteResetTokensOf(rec.email);
  await repo.deleteSessionsOf(rec.email);   // overal uitloggen
  await repo.clearThrottle(throttleKey(rec.email));
  return { status: 200, jsonBody: { ok: true } };
}

const requireAdmin = (user) => perm.require(user, 'accounts:manage');

// Accounts beheren = de leden van de eigen organisatie die een lokaal account hebben. Je beheert alleen leden met een rol tot en met die van
// jezelf en nooit je eigen lidmaatschap (je eigen wachtwoord wijzig je bij Account; zo kun je jezelf ook niet buitensluiten of verheffen).
// Een account is van de persoon en kan in meerdere organisaties een lidmaatschap hebben; de rol hoort bij het lidmaatschap.
const manageable = (user, m) => perm.canManageRole(user, m.role) && m.email !== user.email;
async function manageTarget(user, repo, rawEmail) {
  requireAdmin(user);
  const email = v.parseAccountEmail(decodeURIComponent(rawEmail));
  const member = await repo.getMembership(user.instanceId, email), entity = await repo.getAccount(email);
  if (!member || !entity) throw new HttpError(404, 'Account niet gevonden.');
  if (!manageable(user, member)) throw new HttpError(403, 'Je kunt dit account niet beheren.');
  return { member, entity };
}
const memberAccount = (m, entity, instanceId) => ({ ...publicAccount(toAccount(entity)), role: m.role, instanceId });

async function listAccounts({ user, repo }) {
  requireAdmin(user);
  const list = [];
  for (const m of await repo.listMembersOf(user.instanceId)) {
    const entity = await repo.getAccount(m.email);
    if (entity) list.push({ ...memberAccount(m, entity, user.instanceId), name: await displayNameOf(repo, m.email), manageable: manageable(user, m) });
  }
  return { status: 200, jsonBody: list };
}

// Het tijdelijke wachtwoord wordt maar één keer getoond; daarna staat er alleen een hash. Bestaat het adres al (de persoon zit in een andere
// organisatie), dan wordt alleen het lidmaatschap toegevoegd: de persoon houdt zijn eigen wachtwoord en er komt geen tijdelijk wachtwoord.
async function createAccount({ user, repo, body, env, now = new Date(), sendMailImpl }) {
  requireAdmin(user);
  const email = v.parseAccountEmail(body && body.email);
  const name = v.parseDisplayName(body && body.name);
  const role = body && body.role !== undefined ? v.parseRole(body.role) : 'gebruiker';   // standaard de minste rechten
  if (!perm.canManageRole(user, role)) throw new HttpError(403, 'Je kunt geen account met deze rol aanmaken.');
  if (await repo.getMembership(user.instanceId, email)) throw new HttpError(409, 'Dit e-mailadres is al lid van deze organisatie.');
  let entity = await repo.getAccount(email), tempPassword = null;
  if (!entity) {
    tempPassword = P.generateTempPassword();
    // role en instanceId in het account zelf zijn alleen nog voor terugdraaien naar de vorige versie; de lidmaatschappen gelden.
    await repo.saveAccount({ email, name, role, instanceId: user.instanceId, mustChange: true, createdAt: now.toISOString(), passwordHash: await P.hashPassword(tempPassword) });
    entity = await repo.getAccount(email);
  }
  await repo.saveMembership({ orgId: user.instanceId, email, role, createdAt: now.toISOString(), source: 'accountbeheer' });
  await presetName(repo, email, name);
  const welcomeSent = tempPassword ? await links.sendWelcome({ repo, env, email, orgId: user.instanceId, now, sendMailImpl }) : false;
  return { status: 201, jsonBody: { account: memberAccount({ role }, entity, user.instanceId), tempPassword, existing: tempPassword === null, welcomeSent } };
}

// Alleen als dit account nergens anders lid is. Anders zou een beheerder van de ene organisatie via een nieuw wachtwoord in een andere
// organisatie kunnen komen. De persoon wijzigt dan zelf zijn wachtwoord.
async function resetAccount({ user, repo, params }) {
  const { entity } = await manageTarget(user, repo, params.email);
  const email = entity.rowKey;
  if ((await repo.listMembershipsOf(email)).some((m) => m.orgId !== user.instanceId)) {
    throw new HttpError(403, 'Dit account hoort ook bij een andere organisatie; alleen de gebruiker zelf kan het wachtwoord wijzigen.');
  }
  const tempPassword = P.generateTempPassword();
  await repo.saveAccount({ ...toAccount(entity), passwordHash: await P.hashPassword(tempPassword), mustChange: true, totpSecret: '', totpPending: '', totpLastStep: 0, recoveryCodes: '[]' }); // ook 2FA terugzetten: telefoon kwijt is een gewone reden voor een reset
  await repo.deleteSessionsOf(email);
  await repo.clearThrottle(throttleKey(email));
  return { status: 200, jsonBody: { tempPassword } };
}

async function setAccountRole({ user, repo, params, body }) {
  const { member, entity } = await manageTarget(user, repo, params.email);
  const role = v.parseRole(body && body.role);
  if (!perm.canManageRole(user, role)) throw new HttpError(403, 'Je kunt deze rol niet toekennen.');
  await repo.saveMembership({ orgId: user.instanceId, email: member.email, role, createdAt: member.createdAt, source: member.source });
  return { status: 200, jsonBody: memberAccount({ role }, entity, user.instanceId) };   // de rol geldt bij het eerstvolgende verzoek
}

// Verwijdert het lidmaatschap. Het account zelf verdwijnt pas als de persoon nergens meer lid is.
async function deleteAccount({ user, repo, params }) {
  const { entity } = await manageTarget(user, repo, params.email);
  const email = entity.rowKey;
  await repo.deleteMembership(user.instanceId, email);
  if (!(await repo.listMembershipsOf(email)).length) {
    await repo.deleteSessionsOf(email);
    await repo.deleteAccount(email);
    await repo.clearThrottle(throttleKey(email));
  }
  return { status: 204 };
}

module.exports = { setAccountRole, login, loginMfa, totpStart, totpEnable, totpDisable, logout, me, changePassword, listAccounts, createAccount, resetAccount, deleteAccount, listChildren, createChild, updateChild, mergeContracts, deleteChild, listEntries, createEntry, createEntries, updateEntry, deleteEntry, getSettings, putRates, putVacations, putStartDate, putOpening, putOwnChildren, putUsers, putSickDay, putHolidays, putPrefs, putMonthStatus, putZeroReg, putAgencyLinks, putCareTypes, putAgencyRates, putHoursLogin, testHoursLogin, comparePortabase, fillPortabase, sendPortabase, listPayouts, importPayouts, importDownloads, passwordResetInfo, forgotPassword, checkLink, renewLink, resetPassword };
