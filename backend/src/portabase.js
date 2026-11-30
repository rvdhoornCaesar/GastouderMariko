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

const textOf = (html) => String(html).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const alertOf = (html) => { const m = /<div[^>]*class="[^"]*alert-danger[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html); return m ? textOf(m[1]).slice(0, 200) : ''; };
const isLoginPage = (html) => /<form[^>]*name="login"/i.test(html) && /name="password"/i.test(html);

// Inloggen en alleen vertellen of het lukt. Geeft { ok: true, landing } (het pad waar Portabase na het inloggen heen stuurt) of gooit een
// PortabaseError met code 'credentials' (gegevens kloppen niet), 'unreachable' (niet bereikbaar of te traag) of 'unexpected' (iets anders).
async function login({ baseUrl, username, password, fetchImpl = fetch }) {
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
  return { ok: true, landing: to.pathname };
}

module.exports = { login, PortabaseError };
