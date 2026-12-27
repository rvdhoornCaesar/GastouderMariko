const { HttpError } = require('./errors');
const perm = require('./permissions');

// Bonnetjes herkennen met Azure AI Document Intelligence (kant-en-klaar model prebuilt-receipt): winkel, datum en totaalbedrag van een
// foto of pdf, om het formulier Kosten toevoegen vooraf in te vullen. De gastouder controleert en slaat zelf op; er wordt hier niets bewaard.
// Instellingen (app settings, gezet door de Bicep als ENABLE_RECEIPTS=true): DOCINTEL_ENDPOINT en DOCINTEL_KEY.
const API_VERSION = '2024-11-30';
const MAX_BYTES = 10 * 1024 * 1024;
const MAGIC = { pdf: [0x25, 0x50, 0x44, 0x46], png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff] };
const bad = (msg) => new HttpError(400, msg);
const scanAvailable = (env = process.env) => !!(env.DOCINTEL_ENDPOINT && env.DOCINTEL_KEY && /^https:\/\//.test(env.DOCINTEL_ENDPOINT));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Het resultaat van prebuilt-receipt omzetten naar wat het formulier nodig heeft (velden die ontbreken of onzeker zijn, blijven leeg).
function receiptFields(result) {
  const doc = result && result.analyzeResult && Array.isArray(result.analyzeResult.documents) ? result.analyzeResult.documents[0] : null;
  const f = (doc && doc.fields) || {};
  const ok = (x) => x && (x.confidence === undefined || x.confidence >= 0.3);
  const merchant = ok(f.MerchantName) && typeof f.MerchantName.valueString === 'string' ? f.MerchantName.valueString.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
  const date = ok(f.TransactionDate) && /^\d{4}-\d{2}-\d{2}$/.test(f.TransactionDate.valueDate || '') ? f.TransactionDate.valueDate : '';
  const cur = ok(f.Total) && f.Total.valueCurrency;
  const raw = cur && typeof cur.amount === 'number' ? cur.amount : ok(f.Total) && typeof f.Total.valueNumber === 'number' ? f.Total.valueNumber : null;
  const total = raw !== null && Number.isFinite(raw) && raw > 0 && raw <= 100000 && (!cur || !cur.currencyCode || cur.currencyCode === 'EUR') ? Math.round(raw * 100) / 100 : null;
  return { merchant, date, total };
}

// Hetzelfde voor een factuur (prebuilt-invoice): leverancier, factuurdatum en totaal.
function invoiceFields(result) {
  const doc = result && result.analyzeResult && Array.isArray(result.analyzeResult.documents) ? result.analyzeResult.documents[0] : null;
  const f = (doc && doc.fields) || {};
  return receiptFields({ analyzeResult: { documents: [{ fields: { MerchantName: f.VendorName, TransactionDate: f.InvoiceDate, Total: f.InvoiceTotal || f.AmountDue } }] } });
}

// POST /api/costs/scan { fileName, file (base64) } -> { merchant, date, total }
async function scanReceipt({ user, body, env = process.env, fetchImpl = fetch, pollMs = 1000, timeoutMs = 25000 }) {
  perm.requireModule(user, 'financieel');
  perm.require(user, 'costs:write');
  const b = body || {};
  if (!scanAvailable(env)) throw new HttpError(501, 'Bonnen herkennen is niet ingesteld.');
  if (typeof b.file !== 'string' || !b.file.length) throw bad('Kies een foto of pdf van de bon.');
  if (b.file.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) throw bad('De bon is te groot (hoogstens 10 MB).');
  const buf = Buffer.from(b.file, 'base64');
  if (!buf.length || buf.length > MAX_BYTES) throw bad('De bon is leeg of te groot (hoogstens 10 MB).');
  if (!Object.values(MAGIC).some((m) => m.every((x, i) => buf[i] === x))) throw bad('Alleen een foto (jpg of png) of een pdf kan worden herkend.');
  return { status: 200, jsonBody: await analyze(b.file, { env, fetchImpl, pollMs, timeoutMs }) };
}

// Laat een bestand (base64) lezen met het model voor bonnen of facturen -> { merchant, date, total }.
async function analyze(file, { model = 'receipt', env = process.env, fetchImpl = fetch, pollMs = 1000, timeoutMs = 25000 } = {}) {
  if (!scanAvailable(env)) throw new HttpError(501, 'Bonnen herkennen is niet ingesteld.');
  const base = env.DOCINTEL_ENDPOINT.replace(/\/+$/, '');
  const headers = { 'Ocp-Apim-Subscription-Key': env.DOCINTEL_KEY, 'content-type': 'application/json' };
  const start = await fetchImpl(`${base}/documentintelligence/documentModels/prebuilt-${model}:analyze?api-version=${API_VERSION}&locale=nl-NL`, {
    method: 'POST', headers, body: JSON.stringify({ base64Source: file }), signal: AbortSignal.timeout(15000) });
  if (start.status !== 202) throw new HttpError(502, `De bon kon niet worden gelezen (${start.status}).`);
  const op = start.headers.get('operation-location');
  if (!op || !op.startsWith(`${base}/`)) throw new HttpError(502, 'De bon kon niet worden gelezen (geen resultaat).');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const r = await fetchImpl(op, { headers: { 'Ocp-Apim-Subscription-Key': env.DOCINTEL_KEY }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new HttpError(502, `De bon kon niet worden gelezen (${r.status}).`);
    const j = await r.json();
    if (j.status === 'succeeded') return (model === 'invoice' ? invoiceFields : receiptFields)(j);
    if (j.status === 'failed') throw new HttpError(422, 'De bon kon niet worden gelezen. Vul de gegevens zelf in.');
  }
  throw new HttpError(504, 'Het lezen van de bon duurde te lang. Vul de gegevens zelf in.');
}

module.exports = { analyze, invoiceFields, scanReceipt, scanAvailable, receiptFields };
