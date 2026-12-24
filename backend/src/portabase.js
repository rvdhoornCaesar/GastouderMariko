// Inloggen bij Portabase (KidsKonnect), het urensysteem van veel gastouderbureaus (bijvoorbeeld https://<bureau>.opvanguren.nl).
// Portabase heeft geen openbare API; inloggen gaat zoals in de browser:
//   1. GET  <url>/login  -> sessiecookie (__Host-portabase_session) en een CSRF-code in het formulier (_token)
//   2. POST <url>/login  met _token, username en password -> een doorverwijzing. Terug naar /login betekent mislukt (de pagina toont dan
//      "Ongeldige gebruikersnaam of wachtwoord."), ergens anders heen betekent ingelogd.
// Het wachtwoord gaat alleen in het POST-verzoek naar Portabase; het komt nooit in een foutmelding, log of antwoord.
const TIMEOUT_MS = 15000;
const UA = 'GastouderUren/1.0 (+urenregistratie gastouder)';

class PortabaseError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Cookies bijhouden tussen de verzoeken (alleen naam=waarde; Portabase zet ze op het eigen domein).
function cookieJar() {
  const jar = new Map();
  return {
    take(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of list) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim()); }
    },
    header: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
  };
}

const DOWNLOAD_PATH = /^\/(?:menu\/overzicht\/download|downloads\/\d+|downloads\/kwalificatie\/\d+|downloads\/jaaroverzicht\/(?:regulier|fiscaal)\/\d{4})$/;
// Bestandsnaam uit Content-Disposition (filename*=UTF-8''... gaat voor filename="...").
function fileNameOf(cd) {
  const v = String(cd || '');
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(v);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* val terug op filename */ } }
  const m = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/i.exec(v);
  return m ? (m[1] !== undefined ? m[1] : m[2]).trim() : '';
}
const textOf = (html) => String(html).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const alertOf = (html) => { const m = /<div[^>]*class="[^"]*alert-danger[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html); return m ? textOf(m[1]).slice(0, 200) : ''; };
const isLoginPage = (html) => /<form[^>]*name="login"/i.test(html) && /name="password"/i.test(html);

// Inloggen. Geeft een sessie terug waarmee de app daarna pagina's kan lezen (sessie.get), of gooit een PortabaseError met code
// 'credentials' (gegevens kloppen niet), 'unreachable' (niet bereikbaar of te traag) of 'unexpected' (iets anders).
async function openSession({ baseUrl, username, password, fetchImpl = fetch }) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new PortabaseError('unexpected', 'Ongeldige URL van het urensysteem.'); }
  if (base.protocol !== 'https:') throw new PortabaseError('unexpected', 'De URL van het urensysteem moet met https:// beginnen.');
  const loginUrl = new URL('/login', base.origin).href;
  const jar = cookieJar();
  const go = async (url, init = {}) => {
    let res;
    try {
      res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), ...init, headers: { 'user-agent': UA, accept: 'text/html', cookie: jar.header(), ...(init.headers || {}) } });
    } catch {
      throw new PortabaseError('unreachable', 'Portabase is niet bereikbaar (controleer de URL bij Admin, of probeer het later opnieuw).');
    }
    jar.take(res);
    return res;
  };
  const sameOrigin = (loc) => { try { const u = new URL(loc, base.origin); return u.origin === base.origin ? u : null; } catch { return null; } };

  // 1. Inlogpagina: sessiecookie en CSRF-code
  const page = await go(loginUrl);
  const html = await page.text();
  const token = (/name="_token"\s+value="([^"]+)"/.exec(html) || [])[1];
  if (page.status !== 200 || !token || !isLoginPage(html)) throw new PortabaseError('unexpected', `De inlogpagina van Portabase ziet er anders uit dan verwacht (status ${page.status}). Klopt de URL?`);

  // 2. Inloggen
  const res = await go(loginUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base.origin, referer: loginUrl },
    body: new URLSearchParams({ _token: token, username, password }).toString() });
  if (res.status === 419) throw new PortabaseError('unexpected', 'Portabase weigerde het verzoek (sessie verlopen). Probeer het opnieuw.');
  if (res.status === 429) throw new PortabaseError('unexpected', 'Portabase meldt te veel pogingen. Wacht even en probeer het later opnieuw.');
  if (res.status < 300 || res.status >= 400) throw new PortabaseError('unexpected', `Onverwacht antwoord van Portabase (status ${res.status}).`);
  const to = sameOrigin(res.headers.get('location') || '');
  if (!to) throw new PortabaseError('unexpected', 'Portabase stuurde door naar een onverwacht adres.');

  // 3. Waar komen we uit? Terug op de inlogpagina = mislukt (met de melding van Portabase).
  const landing = await go(to.href);
  const body = landing.status === 200 ? await landing.text() : '';
  if (to.pathname.replace(/\/+$/, '') === '/login' || isLoginPage(body)) {
    throw new PortabaseError('credentials', alertOf(body) || 'Ongeldige gebruikersnaam of wachtwoord.');
  }

  // Een pagina binnen Portabase lezen (alleen GET, alleen op hetzelfde adres). Een doorverwijzing naar /login betekent dat de sessie weg is.
  async function get(path) {
    const u = sameOrigin(path);
    if (!u) throw new PortabaseError('unexpected', 'Onverwacht adres in Portabase.');
    const r = await go(u.href);
    if (r.status >= 300 && r.status < 400) {
      const loc = sameOrigin(r.headers.get('location') || '');
      if (loc && loc.pathname.replace(/\/+$/, '') === '/login') throw new PortabaseError('unexpected', 'De sessie bij Portabase is verlopen. Probeer het opnieuw.');
      throw new PortabaseError('unexpected', `Portabase stuurde ${u.pathname} door naar een andere pagina.`);
    }
    if (r.status !== 200) throw new PortabaseError('unexpected', `Portabase gaf status ${r.status} voor ${u.pathname}.`);
    return r.text();
  }
  // Een formulier versturen (POST, application/x-www-form-urlencoded), zoals de browser doet bij Opslaan. Geeft de status en de
  // doorverwijzing terug; of het gelukt is, controleert de aanroeper door de pagina daarna opnieuw te lezen.
  async function send(path, fields) {
    const u = sameOrigin(path);
    if (!u) throw new PortabaseError('unexpected', 'Onverwacht adres in Portabase.');
    if (/verzenden/i.test(u.pathname)) throw new PortabaseError('unexpected', 'Verzenden gebeurt nooit vanuit de app.');
    const body = new URLSearchParams();
    for (const [k, v] of fields) body.append(k, v);
    const r = await go(u.href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base.origin, referer: u.href }, body: body.toString() });
    if (r.status === 419) throw new PortabaseError('unexpected', 'Portabase weigerde het opslaan (sessie verlopen). Probeer het opnieuw.');
    return { status: r.status, location: r.headers.get('location') || '' };
  }
  // Verzenden naar de ouder (onomkeerbaar): alleen voor precies /mijn-uren/urenregistraties/<nr>/verzenden, met de CSRF-code van de
  // bevestigingspagina, zoals Doorgaan in Portabase. Losgehouden van send, dat verzenden altijd weigert.
  async function submitRegistration(id) {
    if (!/^\d+$/.test(String(id))) throw new PortabaseError('unexpected', 'Ongeldige registratie.');
    const path = `/mijn-uren/urenregistraties/${id}/verzenden`;
    const html = await get(path);
    const form = /<form\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
    const action = form && sameOrigin(unescapeHtml(form[1]));
    const token = form && ((/<input\b(?=[^>]*name="_token")[^>]*value="([^"]*)"/i.exec(form[2]) || [])[1]);
    if (!action || action.pathname !== path || !token) throw new PortabaseError('unexpected', 'De bevestigingspagina voor verzenden ziet er anders uit dan verwacht; er is niets verzonden.');
    const r = await go(action.href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base.origin, referer: action.href }, body: new URLSearchParams({ _token: unescapeHtml(token) }).toString() });
    if (r.status === 419) throw new PortabaseError('unexpected', 'Portabase weigerde het verzenden (sessie verlopen). Probeer het opnieuw.');
    return { status: r.status, location: r.headers.get('location') || '' };
  }
  // Een bestand downloaden (alleen /menu/overzicht/download, zoals de downloadknop bij Uitbetalingen). Geeft de bytes en het type.
  // Ook de downloads van /downloads (jaaroverzichten, kwalificaties, algemene documenten en formulieren).
  // Doorverwijzingen (bijvoorbeeld naar een opslagadres voor het bestand) worden gevolgd, hoogstens 3: op hetzelfde adres met de sessie,
  // naar een ander https-adres zonder cookies. Een jaaroverzicht wordt soms pas bij het opvragen gemaakt: daarom een eigen wachttijd.
  async function getFile(path, { timeoutMs = TIMEOUT_MS } = {}) {
    const u = sameOrigin(path);
    if (!u || !DOWNLOAD_PATH.test(u.pathname)) throw new PortabaseError('unexpected', 'Onverwacht downloadadres in Portabase.');
    let url = u, r;
    for (let hop = 0; ; hop++) {
      const own = url.origin === base.origin;
      const init = { headers: { accept: 'application/pdf,*/*' }, signal: AbortSignal.timeout(timeoutMs) };
      if (own) { try { r = await go(url.href, init); } catch (e) { if (e instanceof PortabaseError && e.code === 'unreachable') throw new PortabaseError('unreachable', 'het downloaden duurde te lang of Portabase was niet bereikbaar'); throw e; } }
      else {
        try { r = await fetchImpl(url.href, { redirect: 'manual', ...init, headers: { 'user-agent': UA, accept: 'application/pdf,*/*' } }); }
        catch (e) { throw new PortabaseError('unreachable', e && e.name === 'TimeoutError' ? 'het downloaden duurde te lang' : 'de download was niet bereikbaar'); }
      }
      if (r.status < 300 || r.status >= 400) break;
      let next;
      try { next = new URL(r.headers.get('location') || '', url); } catch { next = null; }
      if (!next || next.protocol !== 'https:') throw new PortabaseError('unexpected', 'Portabase stuurde de download door naar een onverwacht adres.');
      if (next.origin === base.origin && next.pathname.replace(/\/+$/, '') === '/login') throw new PortabaseError('unexpected', 'de sessie bij Portabase is verlopen');
      if (hop >= 3) throw new PortabaseError('unexpected', 'te veel doorverwijzingen');
      url = next;
    }
    if (r.status !== 200) throw new PortabaseError('unexpected', `Portabase gaf status ${r.status}`);
    let buf;
    try { buf = Buffer.from(await r.arrayBuffer()); } catch { throw new PortabaseError('unreachable', 'het downloaden duurde te lang'); }
    return { buf, contentType: r.headers.get('content-type') || '', fileName: fileNameOf(r.headers.get('content-disposition')) };
  }
  return { landing: to.pathname, get, send, submitRegistration, getFile };
}

// Alleen inloggen en vertellen of het lukt (Verbinding testen).
async function login(opts) {
  const s = await openSession(opts);
  return { ok: true, landing: s.landing };
}

// --- Pagina's lezen. Portabase heeft geen API; deze functies lezen de HTML zoals de server die stuurt (zie README). Ze geven alleen
// contractnummers, datums en tijden terug, geen namen of adressen.
const unescapeHtml = (s) => String(s).replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const MONTHS = { jan: 1, feb: 2, mrt: 3, maa: 3, apr: 4, mei: 5, jun: 6, jul: 7, aug: 8, sep: 9, okt: 10, nov: 11, dec: 12 };
// "nov 2026" of "november 2026" -> "2026-11"
function monthOf(text) {
  const m = /([a-z]{3})[a-z]*\.?\s+(\d{4})/i.exec(String(text));
  const n = m && MONTHS[m[1].toLowerCase()];
  return n ? `${m[2]}-${String(n).padStart(2, '0')}` : null;
}
const CONTRACT_NR = /\b(\d{4}\.\d{3,6})\b/;
const pad = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim()); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''; };

// Lijst op /mijn-uren/urenregistraties: per registratie het nummer, de maand, het contractnummer, de naam van het kind (kolom
// "Naam kind", om op naam te kunnen koppelen; wordt niet bewaard) en of hij nog te wijzigen is (alleen dan staat er een link naar
// .../wijzigen; na verzenden niet meer).
function parseRegistrationList(html) {
  const out = [];
  for (const table of String(html).match(/<table[\s>][\s\S]*?<\/table>/gi) || [String(html)]) {
  const heads = (table.match(/<th[\s>][\s\S]*?<\/th>/gi) || []).map(textOf);
  let nameCol = heads.findIndex((t) => /naam kind/i.test(t));
  if (nameCol < 0) nameCol = heads.findIndex((t) => /^kind$/i.test(t));
  for (const row of table.match(/<tr[\s>][\s\S]*?<\/tr>/gi) || []) {
    const id = (/\/mijn-uren\/urenregistraties\/(\d+)(?=["\/])/.exec(row) || [])[1];
    if (!id) continue;
    const cells = (row.match(/<td[\s\S]*?<\/td>/gi) || []).map(textOf);
    const month = cells.map(monthOf).find(Boolean) || null;
    const nr = cells.map((c) => (CONTRACT_NR.exec(c) || [])[1]).find(Boolean) || null;
    if (!month || !nr) continue;
    out.push({ id, month, contractNumber: nr, childName: nameCol >= 0 && cells[nameCol] ? cells[nameCol] : '', editable: new RegExp(`/urenregistraties/${id}/wijzigen`).test(row) });
  }
  }
  return out;
}

// De wijzigen-pagina: de dagen staan als JSON in het attribuut :days van <registration-editor>. Per dag de blokken met begin- en eindtijd
// (alleen ingevulde blokken). Het contractnummer en de status staan links op de pagina.
function parseRegistration(html) {
  const m = /<registration-editor\b[^>]*\s:days="([^"]*)"/i.exec(String(html));
  if (!m) throw new PortabaseError('unexpected', 'Het invulscherm van Portabase ziet er anders uit dan verwacht.');
  let days;
  try { days = JSON.parse(unescapeHtml(m[1])); } catch { throw new PortabaseError('unexpected', 'Het invulscherm van Portabase kon niet worden gelezen.'); }
  const label = (name) => { const r = new RegExp(`<label>\\s*${name}\\s*</label>\\s*<span>([\\s\\S]*?)</span>`, 'i').exec(html); return r ? textOf(r[1]) : ''; };
  const out = {}, dates = [], comments = {};
  for (const [date, d] of Object.entries(days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    dates.push(date);
    const list = d && Array.isArray(d.entries) ? d.entries : [];
    comments[date] = list.map((e) => String((e && e.comment) || ''));
    const blocks = list.map((e) => ({ start: pad(e && e.startTime), end: pad(e && e.endTime) })).filter((b) => b.start && b.end);
    if (blocks.length) out[date] = blocks;
  }
  // Voor opslaan: de CSRF-code en het adres van het formulier (PUT /mijn-uren/urenregistraties/<nr>).
  const form = /<form\b[^>]*action="([^"]*\/mijn-uren\/urenregistraties\/\d+)"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  const token = form && ((/<input\b(?=[^>]*name="_token")[^>]*value="([^"]*)"/i.exec(form[2]) || [])[1]);
  return { contractNumber: (CONTRACT_NR.exec(label('Contractnummer')) || [])[1] || null, status: label('Status'), days: out,
    dates: dates.sort(), comments, form: form && token ? { action: unescapeHtml(form[1]), token: unescapeHtml(token) } : null };
}

// Het scherm Nieuwe urenregistratie (/mijn-uren/urenregistraties/toevoegen): de contracten staan als JSON in het attribuut :contracts van
// <create-registration-form>, met id (intern nummer), start_date en end_date (UTC) en description ("2025.00051 - naam kind"). Plus de
// CSRF-code en het adres van het formulier (POST /mijn-uren/urenregistraties met year, month en contract_id).
const localDate = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' }); };
function parseCreateForm(html) {
  const m = /<create-registration-form\b[^>]*\s:contracts="([^"]*)"/i.exec(String(html));
  if (!m) throw new PortabaseError('unexpected', 'Het scherm Nieuwe urenregistratie van Portabase ziet er anders uit dan verwacht.');
  let list;
  try { list = JSON.parse(unescapeHtml(m[1])); } catch { throw new PortabaseError('unexpected', 'De contracten in Portabase konden niet worden gelezen.'); }
  const contracts = (Array.isArray(list) ? list : []).filter((c) => c && Number.isInteger(c.id)).map((c) => {
    const desc = String(c.description || '');
    const nr = (CONTRACT_NR.exec(desc) || [])[1] || null;
    return { id: c.id, contractNumber: nr, childName: desc.replace(/^\s*[\d.]+\s*-\s*/, '').trim(), start: localDate(c.start_date), end: c.end_date ? localDate(c.end_date) : null };
  });
  const form = /<form\b[^>]*action="([^"]*\/mijn-uren\/urenregistraties)"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  const token = form && ((/<input\b(?=[^>]*name="_token")[^>]*value="([^"]*)"/i.exec(form[2]) || [])[1]);
  return { contracts, form: form && token ? { action: unescapeHtml(form[1]), token: unescapeHtml(token) } : null };
}

// Uitbetalingen (/financieel/uitbetalingen, 10 per pagina, met ?page=N): per uitbetaling het betalingsnummer (B26.01354), de omschrijving
// ("nov 2026/ACHTERNAAM", de maand en de achternaam van de ouders), het bedrag, de status, de vraagouderfactuur met de data, en het nummer
// van de download (uitbetalingsspecificatie, pdf). Plus het hoogste paginanummer uit de paginering, en het aantal regels waarin geen
// betalingsnummer is herkend (unread).
const DUTCH_DATE = /(\d{1,2})\s+([a-z]{3})[a-z]*\.?\s+(\d{4})/i;
const dateOf = (t) => { const m = DUTCH_DATE.exec(String(t || '')); const n = m && MONTHS[m[2].toLowerCase()]; return n ? `${m[3]}-${String(n).padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };
const amountOf = (t) => { const m = /(-?)\s*€?\s*(-?)([\d.]+),(\d{2})/.exec(String(t || '')); return m ? Number(`${m[1] || m[2]}${m[3].replace(/\./g, '')}.${m[4]}`) : null; };
function parsePayouts(html) {
  const s = String(html);
  const body = (/<tbody[\s>][\s\S]*?<\/tbody>/i.exec(s) || [s])[0];
  const payouts = [];
  let unread = 0;
  for (const row of body.match(/<tr[\s>][\s\S]*?<\/tr>/gi) || []) {
    const cells = row.match(/<td[\s>][\s\S]*?<\/td>/gi) || [];
    if (cells.length < 4) continue;
    const number = (/\b([A-Z]{1,3}\d{2}\.\d{3,7})\b/.exec(textOf(cells[0])) || [])[1];
    if (!number) { unread++; continue; }
    // De omschrijving staat in een eigen kolom (en voor smalle schermen nog eens in de eerste).
    const desc = textOf(cells[1]).replace(/\s+/g, ' ').trim();
    const slash = desc.indexOf('/');
    const info = cells[4] || '';
    const ext = (/class="extended-info"[^>]*>([\s\S]*?)<\/div>/i.exec(info) || [])[1] || '';
    const line = (label) => { const m = new RegExp(`${label}\\s*:\\s*([^<]*)`, 'i').exec(ext); return m ? m[1].trim() : ''; };
    const dl = /\/menu\/overzicht\/download\?t=payment&(?:amp;)?id=(\d+)/.exec(row);
    payouts.push({
      number, description: desc, month: monthOf(desc), name: slash >= 0 ? desc.slice(slash + 1).trim() : '',
      amount: amountOf(textOf(cells[2]).replace(/\(.*?\)/g, '')), status: textOf(cells[3]).trim(),
      invoice: (/invoice-info[^>]*>\s*([^<\s][^<]*?)\s*</.exec(info) || [])[1] || null,
      invoiceDate: dateOf(line('Fact\\.?\\s*datum')), paidDate: dateOf(line('Betaald')), downloadId: dl ? dl[1] : null,
    });
  }
  const pages = [...s.matchAll(/[?&;]page=(\d+)/g)].map((m) => Number(m[1]));
  return { payouts, lastPage: Math.max(1, ...pages), unread };
}

// Downloads (/downloads): vier lijsten. De soort komt uit het adres van de link: /downloads/jaaroverzicht/<regulier|fiscaal>/<jaar>,
// /downloads/kwalificatie/<nr> (met afgiftedatum en Geldig tot) en /downloads/<nr> (Algemeen of Formulieren; welke van de twee staat in
// de kop boven of in de tabel). Per item een vaste sleutel, zodat een tweede keer ophalen niets dubbel binnenhaalt.
function parseDownloads(html) {
  const s = String(html), items = [];
  const tables = [...s.matchAll(/<table[\s>][\s\S]*?<\/table>/gi)];
  let prevEnd = 0;
  for (const t of tables) {
    const table = t[0];
    const head = s.slice(prevEnd, t.index) + (table.split(/<tbody/i)[0] || '');
    prevEnd = t.index + table.length;
    const sec = [...head.matchAll(/\b(Algemeen|Formulieren)\b/g)].pop();
    const section = sec && sec[1] === 'Formulieren' ? 'formulier' : 'algemeen';
    for (const row of table.match(/<tr[\s>][\s\S]*?<\/tr>/gi) || []) {
      const cells = (row.match(/<td[\s>][\s\S]*?<\/td>/gi) || []);
      if (!cells.length) continue;
      const first = cells[0].replace(/<small[\s\S]*?<\/small>/gi, ' ').replace(/<br\s*\/?>[\s\S]*$/i, ' ');
      const title = unescapeHtml(textOf(first));
      for (const m of row.matchAll(/href="[^"]*?(\/downloads\/jaaroverzicht\/(regulier|fiscaal)\/(\d{4}))"/g)) {
        items.push({ kind: 'jaaroverzicht', key: `jaaroverzicht:${m[2]}:${m[3]}`, path: m[1], year: m[3], title: `Jaaroverzicht ${m[3]} (${m[2] === 'fiscaal' ? 'kasstelsel' : 'factuurstelsel'})`, version: '' });
      }
      const kw = /href="[^"]*?(\/downloads\/kwalificatie\/(\d+))"(?:[^>]*\btitle="([^"]*)")?/.exec(row);
      if (kw) {
        const dates = cells.slice(1).map((c) => dateOf(textOf(c)));
        items.push({ kind: 'kwalificatie', key: `kwalificatie:${kw[2]}`, path: kw[1], title: textOf(cells[0]).replace(/\s+/g, ' ').trim(), fileName: kw[3] ? unescapeHtml(kw[3]) : '',
          issued: dates[0] || null, expires: dates[1] || null, version: dates[1] || '' });
        continue;
      }
      const dl = /href="[^"]*?(\/downloads\/(\d+))"/.exec(row);
      if (dl) {
        const sub = (/<small[^>]*>([\s\S]*?)<\/small>/i.exec(cells[0]) || [])[1];
        const changed = cells.slice(1).map((c) => dateOf(textOf(c))).find(Boolean) || null;
        items.push({ kind: section, key: `download:${dl[2]}`, path: dl[1], title, note: sub ? unescapeHtml(textOf(sub)).slice(0, 300) : '', changed, version: changed || '' });
      }
    }
  }
  return items;
}

// Namen vergelijken: hoofdletters, accenten en leestekens tellen niet mee.
const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
// Is de naam in Portabase dit kind? Gelijke volledige naam; of voornaam vooraan en achternaam achteraan (Portabase noemt soms ook
// tweede voornamen); zonder achternaam in de app: alleen de eerste voornaam.
function sameChild(child, pbName) {
  const p = normName(pbName), full = normName(child.name), f = normName(child.firstName), l = normName(child.lastName);
  if (!p) return false;
  if (full && p === full) return true;
  if (f && l) return (p === `${f} ${l}`) || (p.startsWith(`${f} `) && p.endsWith(` ${l}`));
  return !!f && p.split(' ')[0] === f.split(' ')[0];
}

module.exports = { parseDownloads, fileNameOf, parsePayouts, parseCreateForm, sameChild, normName, login, openSession, parseRegistrationList, parseRegistration, monthOf, PortabaseError };
