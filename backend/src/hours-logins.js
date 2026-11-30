const crypto = require('crypto');

// Inloggegevens van de gastouder voor het urensysteem van een gastouderbureau (bijvoorbeeld Portabase), om later de uren automatisch in te
// vullen. Het wachtwoord moet terug te lezen zijn (de app moet ermee kunnen inloggen), dus het staat versleuteld in de opslag (AES-256-GCM).
// Het gaat nooit terug naar de pagina, de export of de logs: de pagina ziet alleen de gebruikersnaam en of er een wachtwoord is.
// Sleutel: afgeleid van dezelfde app-setting als de 2FA-geheimen (TOTP_KEY, anders de opslagverbinding), maar met een eigen doel, zodat
// de twee sleutels los van elkaar staan. Het bureau zit als extra gegeven in de versleuteling: een wachtwoord werkt alleen bij zijn eigen bureau.
function key(env = process.env) {
  const ikm = env.TOTP_KEY || env.TABLES_CONNECTION || env.AzureWebJobsStorage;
  if (!ikm) throw new Error('Geen sleutel beschikbaar voor inloggegevens.');
  return Buffer.from(crypto.hkdfSync('sha256', ikm, 'gastouder-uren', 'hours-login-v1', 32));
}
function seal(plain, agencyId, env) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(env), iv);
  c.setAAD(Buffer.from(String(agencyId)));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('$');
}
// Alleen voor de koppeling met het urensysteem (nog te bouwen). Gooit een fout als de sleutel niet past (bijvoorbeeld na herstel in een andere omgeving).
function unseal(stored, agencyId, env) {
  const [v, iv, tag, ct] = String(stored).split('$');
  if (v !== 'v1') throw new Error('Onbekend formaat');
  const d = crypto.createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(String(agencyId)));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// Wat de pagina en de export te zien krijgen: nooit het (versleutelde) wachtwoord.
const publicView = (list) => (list || []).map((l) => ({ agencyId: l.agencyId, username: l.username, hasPassword: !!l.password, updatedAt: l.updatedAt || '', updatedBy: l.updatedBy || '', lastTest: l.lastTest || null }));

module.exports = { seal, unseal, publicView };
