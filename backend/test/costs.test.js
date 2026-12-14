const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const c = require('../src/costs');

// Module Financieel plus: kosten bijhouden, tegen een echte Azurite (Table).
const PORT = 10126;
const CONN = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;TableEndpoint=http://127.0.0.1:${PORT}/devstoreaccount1;`;
let azurite, dir, base;
const waitForPort = (port) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 20000;
  (function try_() {
    const s = net.connect(port, '127.0.0.1').once('connect', () => { s.destroy(); resolve(); })
      .once('error', () => { s.destroy(); Date.now() > deadline ? reject(new Error('Azurite start niet')) : setTimeout(try_, 200); });
  })();
});
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-cost-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', String(PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(PORT);
  base = createRepo(CONN);
});
test.after(() => { azurite.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const beheerder = (org, modules = ['financieel']) => ({ email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules });
const gebruiker = (org, modules = ['financieel']) => ({ email: `geb@${org}.nl`, kind: 'local', role: 'gebruiker', instanceId: org, modules });
const run = (fn, user, extra = {}) => fn({ user, repo: base.forInstance(user.instanceId), env: {}, params: {}, query: {}, ...extra });
const add = (user, extra = {}) => run(c.createCost, user, { body: { date: '2026-03-14', amount: '12,50', category: 'speelgoed', description: 'Duplo', ...extra } });

test('kosten toevoegen, per jaar opvragen, wijzigen en verwijderen; alleen met de module en als beheerder', async () => {
  const u = beheerder('costa');
  await assert.rejects(run(c.listCosts, beheerder('costa', [])), (e) => e.status === 403 && e.extra.code === 'module_off');
  await assert.rejects(add(beheerder('costa', [])), { status: 403 });
  await assert.rejects(run(c.listCosts, gebruiker('costa')), { status: 403 });
  await assert.rejects(add(gebruiker('costa')), { status: 403 });
  const a = (await add(u)).jsonBody;
  assert.deepEqual([a.date, a.amount, a.category, a.description, a.documentId, a.by], ['2026-03-14', 12.5, 'speelgoed', 'Duplo', null, 'beh@costa.nl']);
  const b = (await add(u, { date: '2026-01-02', amount: 99.999, category: 'verzekering', description: 'Aansprakelijkheid' })).jsonBody;
  assert.equal(b.amount, 100);
  await add(u, { date: '2025-12-31', description: 'Vorig jaar' });
  const y = (await run(c.listCosts, u, { query: { year: '2026' } })).jsonBody;
  assert.deepEqual(y.costs.map((x) => x.id), [b.id, a.id]);
  assert.ok(y.categories.includes('eten'));
  assert.equal((await run(c.listCosts, u)).jsonBody.costs.length, 3);
  await assert.rejects(run(c.listCosts, u, { query: { year: '26' } }), { status: 400 });
  // een andere administratie ziet niets
  assert.deepEqual((await run(c.listCosts, beheerder('costb'))).jsonBody.costs, []);
  await assert.rejects(run(c.updateCost, beheerder('costb'), { params: { id: a.id }, body: { date: '2026-03-14', amount: 1, category: 'eten', description: 'x' } }), { status: 404 });
  // wijzigen, met een bon uit Documenten
  await base.forInstance('costa').saveDocument({ id: 'bon0000001', title: 'Bon Duplo', category: 'bon' });
  await assert.rejects(run(c.updateCost, u, { params: { id: a.id }, body: { ...a, documentId: 'bestaatniet1' } }), { status: 400 });
  const upd = (await run(c.updateCost, u, { params: { id: a.id }, body: { date: '2026-03-15', amount: 15, category: 'eten', description: 'Fruit', documentId: 'bon0000001' } })).jsonBody;
  assert.deepEqual([upd.date, upd.amount, upd.category, upd.description, upd.documentId, upd.by], ['2026-03-15', 15, 'eten', 'Fruit', 'bon0000001', 'beh@costa.nl']);
  // verwijderen, ook twee keer
  assert.equal((await run(c.deleteCost, u, { params: { id: a.id } })).status, 204);
  assert.equal((await run(c.deleteCost, u, { params: { id: a.id } })).status, 204);
  await assert.rejects(run(c.deleteCost, u, { params: { id: '../x' } }), { status: 404 });
  assert.deepEqual((await run(c.listCosts, u, { query: { year: '2026' } })).jsonBody.costs.map((x) => x.id), [b.id]);
});

test('invoer controleren: datum, bedrag, soort en omschrijving', async () => {
  const u = beheerder('costc');
  await assert.rejects(add(u, { date: '14-03-2026' }), { status: 400 });
  await assert.rejects(add(u, { amount: 0 }), { status: 400 });
  await assert.rejects(add(u, { amount: '-5' }), { status: 400 });
  await assert.rejects(add(u, { amount: 'veel' }), { status: 400 });
  await assert.rejects(add(u, { amount: 100001 }), { status: 400 });
  await assert.rejects(add(u, { category: 'btw' }), { status: 400 });
  await assert.rejects(add(u, { description: '  ' }), { status: 400 });
  await assert.rejects(add(u, { description: 'x'.repeat(201) }), { status: 400 });
  assert.deepEqual((await run(c.listCosts, u)).jsonBody.costs, []);
});

test('terugkerende kosten: toevoegen, wijzigen en verwijderen, met controle van herhaling en einddatum', async () => {
  const u = beheerder('costd');
  const body = { start: '2026-01-15', interval: 'maand', amount: '35', category: 'communicatie', description: 'Internet' };
  await assert.rejects(run(c.listRecurringCosts, gebruiker('costd')), { status: 403 });
  await assert.rejects(run(c.createRecurringCost, beheerder('costd', []), { body }), (e) => e.status === 403 && e.extra.code === 'module_off');
  await assert.rejects(run(c.createRecurringCost, u, { body: { ...body, interval: 'week' } }), { status: 400 });
  await assert.rejects(run(c.createRecurringCost, u, { body: { ...body, start: '' } }), { status: 400 });
  await assert.rejects(run(c.createRecurringCost, u, { body: { ...body, end: '2025-12-31' } }), (e) => e.status === 400 && /vóór/.test(e.message));
  const r = (await run(c.createRecurringCost, u, { body })).jsonBody;
  assert.deepEqual([r.start, r.end, r.interval, r.amount, r.category, r.description], ['2026-01-15', null, 'maand', 35, 'communicatie', 'Internet']);
  const upd = (await run(c.updateRecurringCost, u, { params: { id: r.id }, body: { ...body, interval: 'jaar', end: '2028-01-14' } })).jsonBody;
  assert.deepEqual([upd.interval, upd.end, upd.by], ['jaar', '2028-01-14', 'beh@costd.nl']);
  assert.deepEqual((await run(c.listRecurringCosts, u)).jsonBody.recurring.map((x) => x.id), [r.id]);
  // losse kosten en terugkerende kosten lopen niet door elkaar
  assert.deepEqual((await run(c.listCosts, u)).jsonBody.costs, []);
  await assert.rejects(run(c.updateRecurringCost, beheerder('coste'), { params: { id: r.id }, body }), { status: 404 });
  assert.equal((await run(c.deleteRecurringCost, u, { params: { id: r.id } })).status, 204);
  assert.deepEqual((await run(c.listRecurringCosts, u)).jsonBody.recurring, []);
});

test('terugkerende kosten: vaste verdeling (zakelijk deel en privé betaald)', async () => {
  const u = beheerder('costf');
  const body = { start: '2026-01-05', interval: 'maand', amount: '12,99', category: 'vergoeding', description: 'Streamingdienst' };
  const plain = (await run(c.createRecurringCost, u, { body })).jsonBody;
  assert.deepEqual([plain.pct, plain.private], [100, false]);
  for (const pct of [0, -5, 101, 'veel']) await assert.rejects(run(c.createRecurringCost, u, { body: { ...body, pct } }), { status: 400 });
  await assert.rejects(run(c.createRecurringCost, u, { body: { ...body, private: 'ja' } }), { status: 400 });
  const r = (await run(c.createRecurringCost, u, { body: { ...body, pct: '25%', private: true } })).jsonBody;
  assert.deepEqual([r.pct, r.private, r.amount], [25, true, 12.99]);
  const upd = (await run(c.updateRecurringCost, u, { params: { id: r.id }, body: { ...body, pct: '33,5', private: true } })).jsonBody;
  assert.deepEqual([upd.pct, upd.private], [33.5, true]);
  // een oude rij zonder de velden blijft bruikbaar; bij wijzigen komen de standaardwaarden erbij
  const old = (await run(c.updateRecurringCost, u, { params: { id: plain.id }, body })).jsonBody;
  assert.deepEqual([old.pct, old.private], [100, false]);
  // nieuwe soorten: cadeautjes, bankkosten en website
  for (const category of ['cadeaus', 'bankkosten', 'website']) assert.equal((await run(c.createCost, u, { body: { date: '2026-03-01', amount: 5, category, description: category } })).jsonBody.category, category);
  // per gewerkte dag (thuiswerkvergoeding)
  const wd = (await run(c.createRecurringCost, u, { body: { ...body, interval: 'werkdag', amount: '3', description: 'Thuiswerk', private: true } })).jsonBody;
  assert.deepEqual([wd.interval, wd.amount, wd.pct, wd.private], ['werkdag', 3, 100, true]);
});

test('eigen soorten kosten: toevoegen, andere naam, verbergen en verwijderen', async () => {
  const u = beheerder('costg');
  const cats = async () => (await run(c.listCostCategories, u)).jsonBody.categories;
  await assert.rejects(run(c.createCostCategory, gebruiker('costg'), { body: { label: 'Zwemles' } }), { status: 403 });
  const list0 = await cats();
  assert.equal(list0[list0.length - 1].key, 'overig');
  assert.equal(list0.find((x) => x.key === 'speelgoed').label, 'Speelgoed en materiaal');
  await assert.rejects(run(c.createCostCategory, u, { body: { label: '  ' } }), { status: 400 });
  await assert.rejects(run(c.createCostCategory, u, { body: { label: 'uitjes' } }), (e) => e.status === 400 && /bestaat al/.test(e.message));
  const list1 = (await run(c.createCostCategory, u, { body: { label: 'Zwemles' } })).jsonBody.categories;
  const zwem = list1.find((x) => x.label === 'Zwemles');
  assert.match(zwem.key, /^eigen_[a-f0-9]{8}$/);
  assert.equal(list1[list1.length - 1].key, 'overig');   // eigen soorten vóór overig
  // een andere organisatie kent de soort niet
  await assert.rejects(run(c.createCost, beheerder('costh'), { body: { date: '2026-03-01', amount: 5, category: zwem.key, description: 'x' } }), { status: 400 });
  const cost = (await run(c.createCost, u, { body: { date: '2026-03-01', amount: 5, category: zwem.key, description: 'Zwemles' } })).jsonBody;
  assert.equal(cost.category, zwem.key);
  // andere naam; een standaardsoort terug naar de standaardnaam
  await run(c.updateCostCategory, u, { params: { key: zwem.key }, body: { label: 'Zwemlessen' } });
  await run(c.updateCostCategory, u, { params: { key: 'speelgoed' }, body: { label: 'Speelgoed' } });
  assert.equal((await cats()).find((x) => x.key === 'speelgoed').label, 'Speelgoed');
  await run(c.updateCostCategory, u, { params: { key: 'speelgoed' }, body: { label: '' } });
  assert.equal((await cats()).find((x) => x.key === 'speelgoed').label, 'Speelgoed en materiaal');
  // verbergen; vergoeding en overig kunnen niet
  await run(c.updateCostCategory, u, { params: { key: 'uitjes' }, body: { hidden: true } });
  assert.equal((await cats()).find((x) => x.key === 'uitjes').hidden, true);
  await assert.rejects(run(c.updateCostCategory, u, { params: { key: 'overig' }, body: { hidden: true } }), { status: 400 });
  await assert.rejects(run(c.updateCostCategory, u, { params: { key: 'eigen_00000000' }, body: { hidden: true } }), { status: 404 });
  // verwijderen: een standaardsoort niet, een gebruikte eigen soort niet
  await assert.rejects(run(c.deleteCostCategory, u, { params: { key: 'uitjes' } }), { status: 400 });
  await assert.rejects(run(c.deleteCostCategory, u, { params: { key: zwem.key } }), { status: 409 });
  await run(c.deleteCost, u, { params: { id: cost.id } });
  await run(c.deleteCostCategory, u, { params: { key: zwem.key } });
  assert.ok(!(await cats()).some((x) => x.key === zwem.key));
});
