const test = require('node:test');
const assert = require('node:assert/strict');
const { scanReceipt, receiptFields, scanAvailable } = require('../src/receipts');

const user = (modules = ['financieel'], role = 'beheerder') => ({ email: 'beh@bon.nl', kind: 'local', role, instanceId: 'bon', modules });
const env = { DOCINTEL_ENDPOINT: 'https://di.example.test/', DOCINTEL_KEY: 'sleutel' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
const RESULT = { status: 'succeeded', analyzeResult: { documents: [{ fields: {
  MerchantName: { valueString: 'Speelgoedwinkel  Centrum', confidence: 0.9 }, TransactionDate: { valueDate: '2026-11-02', confidence: 0.9 },
  Total: { valueCurrency: { amount: 23.5, currencyCode: 'EUR' }, confidence: 0.95 } } }] } };
const fake = (steps) => {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const s = steps.shift();
    return { status: s.status || 200, ok: (s.status || 200) < 300, headers: { get: (h) => (s.headers || {})[h.toLowerCase()] || null }, json: async () => s.json };
  };
  fn.calls = calls;
  return fn;
};

test('velden uit het resultaat van prebuilt-receipt', () => {
  assert.deepEqual(receiptFields(RESULT), { merchant: 'Speelgoedwinkel Centrum', date: '2026-11-02', total: 23.5 });
  assert.deepEqual(receiptFields({ analyzeResult: { documents: [] } }), { merchant: '', date: '', total: null });
  // onzeker of een andere munt: leeg laten
  assert.equal(receiptFields({ analyzeResult: { documents: [{ fields: { Total: { valueCurrency: { amount: 5, currencyCode: 'USD' }, confidence: 0.9 } } }] } }).total, null);
  assert.equal(receiptFields({ analyzeResult: { documents: [{ fields: { Total: { valueCurrency: { amount: 5 }, confidence: 0.1 } } }] } }).total, null);
  assert.equal(scanAvailable({}), false);
  assert.equal(scanAvailable(env), true);
});

test('bon herkennen: analyseren, wachten op het resultaat, en de controles', async () => {
  const f = fake([{ status: 202, headers: { 'operation-location': 'https://di.example.test/documentintelligence/documentModels/prebuilt-receipt/analyzeResults/1' } }, { json: { status: 'running' } }, { json: RESULT }]);
  const r = await scanReceipt({ user: user(), body: { file: PNG }, env, fetchImpl: f, pollMs: 1 });
  assert.deepEqual(r.jsonBody, { merchant: 'Speelgoedwinkel Centrum', date: '2026-11-02', total: 23.5 });
  assert.match(f.calls[0].url, /^https:\/\/di\.example\.test\/documentintelligence\/documentModels\/prebuilt-receipt:analyze\?api-version=/);
  assert.equal(f.calls[0].opts.headers['Ocp-Apim-Subscription-Key'], 'sleutel');
  assert.equal(JSON.parse(f.calls[0].opts.body).base64Source, PNG);
  // niet ingesteld, geen recht, geen module, verkeerd bestand
  await assert.rejects(scanReceipt({ user: user(), body: { file: PNG }, env: {}, fetchImpl: f }), { status: 501 });
  await assert.rejects(scanReceipt({ user: user(['documenten']), body: { file: PNG }, env, fetchImpl: f }), { status: 403 });
  await assert.rejects(scanReceipt({ user: user(['financieel'], 'gebruiker'), body: { file: PNG }, env, fetchImpl: f }), { status: 403 });
  await assert.rejects(scanReceipt({ user: user(), body: { file: Buffer.from('hallo').toString('base64') }, env, fetchImpl: f }), { status: 400 });
  // een resultaat-adres buiten de eigen resource wordt niet gevolgd (de sleutel gaat nergens anders heen)
  await assert.rejects(scanReceipt({ user: user(), body: { file: PNG }, env, fetchImpl: fake([{ status: 202, headers: { 'operation-location': 'https://elders.example/x' } }]), pollMs: 1 }), { status: 502 });
  await assert.rejects(scanReceipt({ user: user(), body: { file: PNG }, env, fetchImpl: fake([{ status: 202, headers: { 'operation-location': 'https://di.example.test/r' } }, { json: { status: 'failed' } }]), pollMs: 1 }), { status: 422 });
  await assert.rejects(scanReceipt({ user: user(), body: { file: PNG }, env, fetchImpl: fake([{ status: 401 }]) }), { status: 502 });
});
