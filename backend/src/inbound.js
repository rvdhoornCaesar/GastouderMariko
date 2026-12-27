const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const perm = require('./permissions');
const v = require('./validation');
const { activeModules } = require('./billing');

// Facturen per mail ontvangen: elke organisatie kan een eigen adres krijgen (gastoudermariko@bon.gastouderuren.nl). Een maildienst (Mailgun)
// neemt de mail aan en stuurt hem als ruwe mail (MIME) naar POST /api/inbound/mime. Hier wordt gecontroleerd of het verzoek echt van de
// maildienst komt, of het adres bestaat en of de afzender mag en echt is; daarna gaan alleen de bijlagen (pdf, jpg, png) in het bakje met
// binnengekomen facturen. De tekst van de mail wordt niet bewaard en er wordt nooit iets automatisch geboekt.
// Instellingen (app settings): INBOUND_MAIL_DOMAIN (bon.gastouderuren.nl) en INBOUND_MAIL_KEY (de HTTP webhook signing key van Mailgun).
const MODULES = ['financieel', 'documenten'];
const MAX_MAIL = 30 * 1024 * 1024;        // het hele verzoek; Static Web Apps laat hoogstens 30 MB door
const MAX_FILE = 10 * 1024 * 1024;        // per bijlage, net als bij Documenten
const MAX_FILES = 10;                     // per mail
const MAX_WAITING = 200;                  // in het bakje per organisatie
const MIN_INLINE_IMAGE = 50 * 1024;       // kleinere plaatjes in de tekst zijn logo's en handtekeningen, geen bonnen
const MAX_AGE_MS = 24 * 3600 * 1000;      // Mailgun probeert het tot 8 uur opnieuw; ouder dan een dag is geen gewone aflevering meer
const KEEP_MS = 30 * 24 * 3600 * 1000;    // hoe lang we weten welke mails al binnen zijn en welke zijn geweigerd
const MAX_REJECTED = 20, MAX_SENDERS = 20;
const TYPES = [
  { ext: 'pdf', type: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  { ext: 'png', type: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { ext: 'jpg', type: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
];
const RESERVED = new Set(['info', 'noreply', 'no-reply', 'donotreply', 'admin', 'administrator', 'beheer', 'support', 'help', 'hulp', 'contact', 'postmaster', 'hostmaster', 'webmaster', 'abuse', 'security', 'root', 'mail', 'mailer-daemon', 'facturen', 'factuur', 'test']);
const ALIAS = /^[a-z0-9](?:[a-z0-9]|[.-](?=[a-z0-9])){1,38}[a-z0-9]$/;

const inboundDomain = (env = process.env) => (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(env.INBOUND_MAIL_DOMAIN || '') ? env.INBOUND_MAIL_DOMAIN : '');
const inboundAvailable = (env = process.env) => !!(inboundDomain(env) && env.INBOUND_MAIL_KEY);
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const clean = (x, max) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Handtekening van Mailgun: HMAC-SHA256 over timestamp + token, met de signing key.
function validSignature({ timestamp, token, signature }, key, now) {
  if (!/^\d{9,12}$/.test(timestamp) || !token || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const want = crypto.createHmac('sha256', key).update(timestamp + token).digest();
  return crypto.timingSafeEqual(want, Buffer.from(signature, 'hex')) && Math.abs(now - Number(timestamp) * 1000) <= MAX_AGE_MS;
}

// De afzender (From) en of die echt is: een geldige DKIM-handtekening van het domein van de afzender zelf, over de hele mail. Een handtekening
// van een ander domein of over een deel van de tekst telt niet. temporary = de DNS gaf even geen antwoord.
async function verifySender(raw, resolver) {
  const { dkimVerify } = require('mailauth/lib/dkim/verify');
  const r = await dkimVerify(raw, resolver ? { resolver } : {});
  const from = Array.isArray(r.headerFrom) && r.headerFrom.length === 1 ? String(r.headerFrom[0]).toLowerCase() : '';
  const own = r.results.filter((x) => x.status && x.status.aligned && !x.status.underSized);
  return { from, genuine: !!from && own.some((x) => x.status.result === 'pass'), temporary: own.some((x) => x.status.result === 'temperror') };
}

// Alleen echte pdf's en foto's (op inhoud, niet op naam), zonder logo's in de tekst van de mail.
function usableFiles(attachments) {
  const out = [];
  for (const a of attachments || []) {
    const data = Buffer.from(a.content || '');
    const t = TYPES.find((x) => x.magic.every((b, i) => data[i] === b));
    if (!t || data.length > MAX_FILE) continue;
    if (t.ext !== 'pdf' && (a.related || a.contentId || a.disposition === 'inline') && data.length < MIN_INLINE_IMAGE) continue;
    const base = clean(a.filename, 140).replace(/[\\/"]/g, '_').replace(/\.[a-z0-9]{1,5}$/i, '') || 'bijlage';
    const hash = sha(data);
    if (!out.some((f) => f.hash === hash)) out.push({ data, hash, fileName: `${base}.${t.ext}`, contentType: t.type });
    if (out.length === MAX_FILES) break;
  }
  return out;
}

// Eén mail voor één organisatie. Geeft terug wat er is gebeurd; gooit alleen bij iets wat later wel kan lukken (dan probeert Mailgun het opnieuw).
async function deliver({ repo, orgId, raw, now, resolver }) {
  const org = await repo.getOrganisation(orgId);
  const modules = activeModules(await repo.getPlan(orgId));
  if (!org || org.status !== 'active' || !MODULES.every((m) => modules.includes(m))) return 'uit';
  const mine = repo.forInstance(orgId), at = now.toISOString();
  const PostalMime = require('postal-mime');
  const mail = await (PostalMime.default || PostalMime).parse(raw);
  const messageKey = sha(mail.messageId ? `id:${mail.messageId}` : raw);
  if (await mine.hasInboundMail(messageKey)) return 'dubbel';
  const sender = await verifySender(raw, resolver);
  const allowed = [...(await repo.listMembersOf(orgId)).map((m) => m.email), ...(await mine.getMailSenders())];
  const reject = async (reason) => {
    const old = (await mine.getRejectedMail()).filter((x) => now - new Date(x.at) < KEEP_MS);
    await mine.setRejectedMail([{ at, from: clean(sender.from, 200), subject: clean(mail.subject, 200), reason }, ...old].slice(0, MAX_REJECTED));
    await mine.markInboundMail(messageKey, at);
    return reason;
  };
  if (!sender.from || !allowed.includes(sender.from)) return reject('afzender');
  if (!sender.genuine && sender.temporary) throw new HttpError(503, 'De afzender kon even niet worden gecontroleerd.');
  if (!sender.genuine) return reject('echtheid');
  const files = usableFiles(mail.attachments);
  if (!files.length) return reject('bijlage');
  const waiting = await mine.listInbox(), known = new Set(waiting.map((x) => x.hash));
  const fresh = files.filter((f) => !known.has(f.hash));
  if (waiting.length + fresh.length > MAX_WAITING) return reject('vol');
  // Vaste id per mail en bestand: gaat het halverwege mis, dan levert opnieuw proberen niets dubbels op. Eerst het bestand, dan de gegevens.
  for (const f of fresh) {
    const id = sha(`${messageKey}:${f.hash}`).slice(0, 16);
    await mine.putDocumentFile(id, f.data, f.contentType);
    await mine.saveInboxItem({ id, from: sender.from, subject: clean(mail.subject, 200), at, fileName: f.fileName, contentType: f.contentType, size: f.data.length, hash: f.hash });
  }
  await mine.markInboundMail(messageKey, at);
  await mine.pruneInboundMail(new Date(now.getTime() - KEEP_MS).toISOString());
  return fresh.length ? 'ontvangen' : 'dubbel';
}

// POST /api/inbound/mime (zonder login). form: de velden van Mailgun (recipient, timestamp, token, signature en body-mime). Het antwoord zegt niet
// waarom iets is geweigerd. Alles wat verwerkt of geweigerd is krijgt 200; een andere status laat Mailgun het later opnieuw proberen.
async function receiveMail({ repo, env = process.env, form, now = new Date(), resolver }) {
  if (!inboundAvailable(env)) throw new HttpError(404, 'Niet gevonden.');
  const f = (k) => { const x = form.get(k); return typeof x === 'string' ? x : ''; };
  if (!validSignature({ timestamp: f('timestamp'), token: f('token'), signature: f('signature') }, env.INBOUND_MAIL_KEY, now)) throw new HttpError(403, 'Ongeldige handtekening.');
  const mime = f('body-mime');
  if (!mime) throw new HttpError(400, 'De mail ontbreekt.');
  const raw = Buffer.from(mime.replace(/\r?\n/g, '\r\n'), 'utf8');
  const end = `@${inboundDomain(env)}`, results = [];
  const aliases = new Set(f('recipient').toLowerCase().split(',').map((x) => x.trim()).filter((x) => x.endsWith(end)).map((x) => x.slice(0, -end.length)).filter((x) => ALIAS.test(x)));
  for (const orgId of new Set((await Promise.all([...aliases].map((a) => repo.getMailAlias(a)))).filter((a) => a && a.active).map((a) => a.orgId))) results.push(await deliver({ repo, orgId, raw, now, resolver }));
  return { status: 200, jsonBody: { ok: true }, results };
}

// --- Adres per organisatie (Admin, platformbeheer) ---
function parseAlias(raw) {
  const a = String(raw ?? '').trim().toLowerCase();
  if (!a) return '';
  if (!ALIAS.test(a)) throw new HttpError(400, 'Kies een adres van 3 tot 40 tekens: kleine letters, cijfers, en ertussen een punt of streepje.');
  if (RESERVED.has(a)) throw new HttpError(400, 'Dit adres is gereserveerd. Kies een ander adres.');
  return a;
}
// PUT /api/organisations/{id}/mail-address { alias } (leeg = uitzetten). Een oud adres ontvangt niets meer, maar blijft bij de organisatie
// horen, zodat facturen die er nog heen gaan nooit bij een andere gastouder terechtkomen.
async function putMailAddress({ user, repo, params, body }) {
  perm.require(user, 'orgs:manage');
  const org = await repo.getOrganisation(String(params.id || '').toLowerCase());
  if (!org) throw new HttpError(404, 'Organisatie niet gevonden.');
  const alias = parseAlias(body && body.alias);
  if (alias && !(await repo.claimMailAlias(alias, org.id))) throw new HttpError(409, 'Dit adres is al in gebruik (geweest) bij een andere organisatie.');
  for (const a of await repo.listMailAliases()) if (a.orgId === org.id && a.alias !== alias && a.active) await repo.saveMailAlias({ ...a, active: false });
  return { status: 200, jsonBody: { mailAlias: alias || null } };
}

// --- Instellingen van de eigen organisatie (beheerder) ---
const guard = (user) => { for (const m of MODULES) perm.requireModule(user, m); perm.require(user, 'settings:write'); };
// GET /api/inbound-mail: het eigen adres, wie ernaar mag mailen, hoeveel er wacht en wat er is geweigerd.
async function getInboundMail({ user, repo, env = process.env, now = new Date() }) {
  guard(user);
  const mine = (await repo.listMailAliases()).find((a) => a.orgId === user.instanceId && a.active);
  if (!inboundAvailable(env) || !mine) return { status: 200, jsonBody: { address: null } };
  return { status: 200, jsonBody: { address: `${mine.alias}@${inboundDomain(env)}`, members: (await repo.listMembersOf(user.instanceId)).map((m) => m.email), senders: await repo.getMailSenders(),
    waiting: (await repo.listInbox()).length, rejected: (await repo.getRejectedMail()).filter((x) => now - new Date(x.at) < KEEP_MS) } };
}
// PUT /api/settings/mail-senders { senders: [email] }: extra afzenders naast de leden.
async function putMailSenders({ user, repo, body }) {
  guard(user);
  if (!body || !Array.isArray(body.senders)) throw new HttpError(400, 'Geef een lijst met e-mailadressen op.');
  const senders = [...new Set(body.senders.map(v.parseAccountEmail))];
  if (senders.length > MAX_SENDERS) throw new HttpError(400, `Hoogstens ${MAX_SENDERS} extra afzenders.`);
  await repo.setMailSenders(senders);
  return { status: 200, jsonBody: { senders } };
}

module.exports = { MAX_MAIL, inboundDomain, inboundAvailable, receiveMail, putMailAddress, getInboundMail, putMailSenders, parseAlias, usableFiles };
