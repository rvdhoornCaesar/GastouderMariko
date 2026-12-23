const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const h = require('../src/handlers');

let azurite, repo, dir;
const env = { ALLOWED_USERS: '' };
const admin = { email: 'beheer@voorbeeld.nl', role: 'beheerder', instanceId: 'main' };
const call = (fn, extra = {}) => fn({ user: admin, repo, env, params: {}, query: {}, ...extra });
const waitForPort = (port) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 20000;
  (function try_() {
    const s = net.connect(port, '127.0.0.1').once('connect', () => { s.destroy(); resolve(); })
      .once('error', () => { s.destroy(); Date.now() > deadline ? reject(new Error('Azurite start niet')) : setTimeout(try_, 200); });
  })();
});
const rejects = (p, re) => assert.rejects(p, (e) => e.status === 400 && re.test(e.message));

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', '10139', '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(10139);
  repo = createRepo('DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;TableEndpoint=http://127.0.0.1:10139/devstoreaccount1;');
  await repo.saveOrganisation({ id: 'main', name: 'Test', createdAt: '2026-01-01' });
});
test.after(() => { azurite.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

// Kind met een contract in 2025 en een in 2026, elk met uren.
async function make(a = {}, b = {}, more = []) {
  const child = { id: `k${Math.random().toString(36).slice(2, 9)}`, firstName: 'Noah', lastName: '', name: 'Noah', birthDate: null, parents: ['', ''], photo: null, holidays: [],
    contracts: [{ id: 'oud', start: '2025-01-01', end: '2025-12-31', rate: null, number: '1', ...a }, { id: 'nieuw', start: '2026-01-01', end: '2026-12-31', rate: null, number: '2', ...b }, ...more] };
  child.contracts.forEach((k) => { k.id = `${child.id}${k.id}`; });
  await repo.saveChild(child);
  const [oud, nieuw] = child.contracts.map((k) => k.id);
  const entry = (date, contractId) => repo.saveEntry({ id: `${date}_${child.id}`, date, contractId, start: '08:00', end: '12:30', note: 'opmerking' });
  for (let i = 1; i <= 25; i++) await entry(`2025-03-${String(i).padStart(2, '0')}`, oud);
  await entry('2026-02-02', nieuw);
  const merge = (extra) => call(h.mergeContracts, { params: { id: child.id }, body: { contractIds: [oud, nieuw], ...extra } });
  return { child, oud, nieuw, merge };
}
const ofContract = async (id) => (await repo.forInstance('main').listEntriesOfMonth('2025-03')).concat(await repo.listEntriesOfMonth('2026-02')).filter((e) => e.contractId === id);

test('samenvoegen: alle uren gaan mee, het laatste contract blijft met de hele periode', async () => {
  const { child, oud, nieuw, merge } = await make({ rate: 8.5 }, { rate: 8.5 });
  const pre = (await merge({ preview: true })).jsonBody;
  assert.equal(pre.entries, 25);
  assert.deepEqual(pre.differs, ['contractnummer']);
  assert.equal((await ofContract(oud)).length, 25);   // de controle verandert niets
  assert.equal((await repo.getChild(child.id)).contracts.length, 2);

  const res = (await merge()).jsonBody;
  assert.equal(res.entries, 25);
  const [k, ...rest] = (await repo.getChild(child.id)).contracts;
  assert.equal(rest.length, 0);
  assert.deepEqual([k.id, k.start, k.end, k.rate, k.number], [nieuw, '2025-01-01', '2026-12-31', 8.5, '2']);
  assert.equal((await ofContract(oud)).length, 0);
  const moved = await ofContract(nieuw);
  assert.equal(moved.length, 26);
  assert.ok(moved.every((e) => e.start === '08:00' && e.end === '12:30' && e.note === 'opmerking'));
});

test('samenvoegen mag ook zonder eigen tarief en met overlappende periodes', async () => {
  const { child, merge } = await make({}, { start: '2025-01-01' });
  assert.equal((await merge()).jsonBody.entries, 25);
  assert.equal((await repo.getChild(child.id)).contracts.length, 1);
});

test('samenvoegen wordt geweigerd als bedragen zouden veranderen; er verandert dan niets', async () => {
  for (const [a, b, re] of [
    [{ rate: 8 }, { rate: 8.5 }, /tarief.*€ 8,00.*€ 8,50/], [{}, { rate: 8.5 }, /geen eigen tarief.*€ 8,50/], [{ rate: 0 }, {}, /€ 0,00.*geen eigen tarief/],
    [{ type: 'bso' }, {}, /soort opvang/], [{ agencyId: 'abc' }, {}, /gastouderbureau/], [{ monthlyHours: 20 }, {}, /vaste aantal uren/], [{ end: '2025-12-30' }, {}, /zonder contract/],
  ]) {
    const { child, oud, merge } = await make(a, b);
    await rejects(merge({ preview: true }), re);
    await rejects(merge(), re);
    assert.equal((await ofContract(oud)).length, 25);
    assert.equal((await repo.getChild(child.id)).contracts.length, 2);
  }
});

test('samenvoegen: een derde contract blijft staan, verkeerde keuzes en rechten', async () => {
  const { child, oud, nieuw, merge } = await make({}, {}, [{ id: 'derde', start: '2027-01-01', end: '2027-12-31', rate: 9 }]);
  await rejects(merge({ contractIds: [oud, oud] }), /Kies twee/);
  await rejects(merge({ contractIds: [oud, 'onbekend'] }), /Kies twee/);
  await assert.rejects(call(h.mergeContracts, { user: { ...admin, role: 'gebruiker' }, params: { id: child.id }, body: { contractIds: [oud, nieuw] } }), (e) => e.status === 403);
  await merge();
  assert.deepEqual((await repo.getChild(child.id)).contracts.map((k) => k.id), [nieuw, `${child.id}derde`]);
});
