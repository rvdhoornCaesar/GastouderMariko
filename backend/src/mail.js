const crypto = require('node:crypto');

// E-mail versturen via Azure Communication Services (REST, zonder extra pakket). Instellingen (app-settings, gezet door de pipeline):
//   ACS_CONNECTION  verbindingsreeks van de Communication Services-resource ("endpoint=https://...;accesskey=...")
//   MAIL_FROM       afzender, bijvoorbeeld noreply@gastouderuren.nl
// Zonder deze twee is mail niet beschikbaar (mailAvailable() = false) en verstuurt de app niets.
const API_VERSION = '2023-03-31';

function parseConnection(cs) {
  const parts = Object.fromEntries(String(cs || '').split(';').filter(Boolean).map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim()]; }));
  if (!parts.endpoint || !parts.accesskey) return null;
  return { endpoint: parts.endpoint.replace(/\/+$/, ''), key: parts.accesskey };
}

const mailAvailable = (env = process.env) => !!(parseConnection(env.ACS_CONNECTION) && env.MAIL_FROM);

// Ondertekening zoals Azure Communication Services die verwacht (HMAC-SHA256 over methode, pad, datum, host en de hash van de inhoud).
function signedHeaders({ method, url, body, key, now = new Date() }) {
  const u = new URL(url);
  const date = now.toUTCString();
  const contentHash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const toSign = `${method}\n${u.pathname}${u.search}\n${date};${u.host};${contentHash}`;
  const signature = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(toSign, 'utf8').digest('base64');
  return {
    'x-ms-date': date,
    'x-ms-content-sha256': contentHash,
    authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}`,
  };
}

// Verstuurt één mail. Gooit een fout als het versturen niet wordt geaccepteerd (de aanroeper logt die; de gebruiker ziet altijd dezelfde melding).
async function sendMail({ to, subject, text, html }, { env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const conn = parseConnection(env.ACS_CONNECTION);
  if (!conn || !env.MAIL_FROM) throw new Error('Mail is niet ingesteld (ACS_CONNECTION en MAIL_FROM).');
  const url = `${conn.endpoint}/emails:send?api-version=${API_VERSION}`;
  const body = JSON.stringify({ senderAddress: env.MAIL_FROM, recipients: { to: [{ address: to }] }, content: { subject, plainText: text, html }, userEngagementTrackingDisabled: true });
  const res = await fetchImpl(url, { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', ...signedHeaders({ method: 'POST', url, body, key: conn.key, now }) }, body });
  if (res.status !== 202) throw new Error(`Mail niet geaccepteerd (status ${res.status}).`);
}

module.exports = { sendMail, mailAvailable, parseConnection, signedHeaders };
