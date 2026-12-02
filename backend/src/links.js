const P = require('./passwords');
const mail = require('./mail');

// Links per mail waarmee iemand zelf een wachtwoord kiest (lokale accounts). Twee soorten, met hetzelfde mechanisme:
//   reset   "Wachtwoord vergeten?", 30 minuten geldig
//   invite  welkomstmail bij een nieuw account, 7 dagen geldig
// De code in de link is 256 bits willekeurig, staat alleen als hash in de opslag en werkt één keer. Per adres is er hoogstens één geldige link:
// een nieuwe link maakt de vorige ongeldig. Een verlopen link blijft (als hash) bewaard tot hij gebruikt of vervangen wordt, zodat de ontvanger
// met zijn e-mailadres een nieuwe kan aanvragen. Werkt alleen als mail is ingesteld (ACS_CONNECTION, MAIL_FROM en APP_URL).
const KINDS = {
  reset: { minutes: 30, valid: '30 minuten' },
  invite: { minutes: 7 * 24 * 60, valid: '7 dagen' },
};
const GAP_MS = 2 * 60 * 1000;   // hoogstens één mail per 2 minuten per adres
const linkAvailable = (env) => mail.mailAvailable(env) && !!env.APP_URL;
const gateKey = (email) => P.hashToken(`reset:${email}`);
const kindOf = (rec) => (rec && rec.kind === 'invite' ? 'invite' : 'reset');   // oudere links hebben geen soort: dat zijn resetlinks
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function message(kind, link, { orgName } = {}) {
  const { valid } = KINDS[kind];
  if (kind === 'invite') {
    const waar = orgName ? ` bij ${orgName}` : '';
    return {
      subject: 'Welkom bij Gastouder Uren',
      text: `Hallo,\n\nEr is een account${waar} voor je aangemaakt in Gastouder Uren. Je logt in met dit e-mailadres.\n\nKies je wachtwoord via deze link (${valid} geldig, één keer te gebruiken):\n${link}\n\nIs de link verlopen? Open hem toch: je kunt daar met je e-mailadres een nieuwe aanvragen.\n\nGastouder Uren`,
      html: `<p>Hallo,</p><p>Er is een account${esc(waar)} voor je aangemaakt in Gastouder Uren. Je logt in met dit e-mailadres.</p><p><a href="${link}">Kies je wachtwoord</a> (${valid} geldig, één keer te gebruiken).</p><p>Is de link verlopen? Open hem toch: je kunt daar met je e-mailadres een nieuwe aanvragen.</p><p>Gastouder Uren</p>`,
    };
  }
  return {
    subject: 'Nieuw wachtwoord voor Gastouder Uren',
    text: `Hallo,\n\nIemand (hopelijk jij) heeft gevraagd om een nieuw wachtwoord voor Gastouder Uren.\n\nKies een nieuw wachtwoord via deze link (${valid} geldig, één keer te gebruiken):\n${link}\n\nHeb je dit niet gevraagd? Dan hoef je niets te doen; je wachtwoord blijft gewoon hetzelfde.\n\nGastouder Uren`,
    html: `<p>Hallo,</p><p>Iemand (hopelijk jij) heeft gevraagd om een nieuw wachtwoord voor Gastouder Uren.</p><p><a href="${link}">Kies een nieuw wachtwoord</a> (${valid} geldig, één keer te gebruiken).</p><p>Heb je dit niet gevraagd? Dan hoef je niets te doen; je wachtwoord blijft gewoon hetzelfde.</p><p>Gastouder Uren</p>`,
  };
}

// Mag er nu een mail naar dit adres? Zo ja, dan wordt de wachttijd meteen gezet.
async function passGate(repo, email, now) {
  const gate = await repo.getThrottle(gateKey(email));
  if (gate && gate.lockedUntil && new Date(gate.lockedUntil) > now) return false;
  await repo.setThrottle(gateKey(email), { count: 1, lockedUntil: new Date(now.getTime() + GAP_MS).toISOString() });
  return true;
}

// Maakt een nieuwe link (de vorige vervalt) en mailt hem. Geeft true als de mail is geaccepteerd. Fouten komen in de log, zonder adres.
async function sendLink({ repo, env, email, kind, now = new Date(), orgName = '', sendMailImpl = mail.sendMail }) {
  const token = P.newToken();
  await repo.deleteResetTokensOf(email);
  await repo.saveResetToken(P.hashToken(token), { email, kind, expiresAt: new Date(now.getTime() + KINDS[kind].minutes * 60 * 1000).toISOString() });
  const link = `${String(env.APP_URL).replace(/\/+$/, '')}/?reset=${encodeURIComponent(token)}`;
  try { await sendMailImpl({ to: email, ...message(kind, link, { orgName }) }, { env }); return true; }
  catch (e) { console.error(`Mail (${kind}) niet verstuurd: ${e.message}`); return false; }
}

// Welkomstmail bij een nieuw lokaal account (als mail is ingesteld). Geeft terug of hij is verstuurd; het tijdelijke wachtwoord blijft daarnaast bestaan.
async function sendWelcome({ repo, env, email, orgId, now = new Date(), sendMailImpl }) {
  if (!env || !linkAvailable(env)) return false;
  let orgName = '';
  try { const o = orgId && await repo.getOrganisation(orgId); orgName = (o && o.name) || ''; } catch { /* dan zonder naam */ }
  await passGate(repo, email, now);
  return sendLink({ repo, env, email, kind: 'invite', now, orgName, sendMailImpl });
}

module.exports = { KINDS, linkAvailable, passGate, sendLink, sendWelcome, kindOf, gateKey };
