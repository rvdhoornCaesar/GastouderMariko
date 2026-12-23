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

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', '10139', '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(10139);
  repo = createRepo('DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;TableEndpoint=http://127.0.0.1:10139/devstoreaccount1;');
  await repo.saveOrganisation({ id: 'main', name: 'Test', createdAt: '2026-01-01' });
});
test.after(() => { azurite.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

// Kind met de opgegeven contracten; op de eerste dag van elke maand van elk contract een registratie.
let n = 0;
async function make(...contracts) {
  const id = `kind${String(++n).padStart(4, '0')}`;
  const child = { id, firstName: 'Noah', lastName: '', name: 'Noah', birthDate: null, parents: ['', ''], photo: null, holidays: [],
    contracts: contracts.map((k, i) => ({ id: `${id}c${i}`, rate: null, number: '1', monthlyHours: null, schedule: null, paidHolidays: false, agencyId: 'bibaloe', type: 'gastouder', ...k })) };
  await repo.saveChild(child);
  for (const k of child.contracts) for (let m = 1; m <= 12; m++) {
    const date = `${k.end.slice(0, 4)}-${String(m).padStart(2, '0')}-01`;
    await repo.saveEntry({ id: `${date}_${k.id}`, date, contractId: k.id, start: '08:00', end: '12:30', note: 'opmerking' });
  }
  const merge = (body = {}, user = admin) => call(h.mergeContracts, { user, params: { id }, body }).then((r) => r.jsonBody);
  const periods = async () => (await repo.getChild(id)).contracts.map((k) => `${k.id.slice(-2)} ${k.start} ${k.end}`);
  const count = async (i) => (await repo.countEntriesOfContracts([`${id}c${i}`]));
  return { id, merge, periods, count };
}
const Y = (y, k) => ({ start: `${y}-01-01`, end: `${y}-12-31`, ...k });
const days = (from) => Array.from({ length: 7 }, (_, i) => (i ? { open: false, from: null, to: null } : { open: true, from, to: '17:00' }));

test('2025 en 2026 bij hetzelfde bureau worden één, 2027 bij een ander bureau blijft apart', async () => {
  const c = await make(Y(2025), Y(2026), Y(2027, { agencyId: 'wecare' }));
  const pre = await c.merge({ preview: true });
  assert.equal(pre.entries, 12);
  assert.deepEqual(pre.separate.map((x) => [x.a.start, x.b.start, x.differs, x.gap]), [['2025-01-01', '2027-01-01', ['gastouderbureau'], false]]);
  assert.equal((await c.periods()).length, 3);   // de controle verandert niets
  assert.equal(await c.count(0), 12);

  assert.equal((await c.merge()).entries, 12);
  assert.deepEqual(await c.periods(), ['c1 2025-01-01 2026-12-31', 'c2 2027-01-01 2027-12-31']);
  assert.deepEqual([await c.count(0), await c.count(1), await c.count(2)], [0, 24, 12]);
  const [e] = (await repo.listEntriesOfMonth('2025-03')).filter((x) => x.id.endsWith(`${c.id}c0`));
  assert.deepEqual([e.contractId, e.start, e.end, e.note], [`${c.id}c1`, '08:00', '12:30', 'opmerking']);
  assert.deepEqual((await c.merge()).merges, []);   // nog een keer: niets meer te doen
});

test('meer dan twee aansluitende contracten, overlap en gelijke tarieven worden ook samengevoegd', async () => {
  const c = await make(Y(2027, { rate: 8.5 }), Y(2025, { rate: 8.5 }), Y(2026, { rate: 8.5, start: '2025-01-01' }));
  assert.equal((await c.merge()).entries, 24);
  assert.deepEqual(await c.periods(), ['c0 2025-01-01 2027-12-31']);
  assert.equal(await c.count(0), 36);
});

test('verschilt er meer dan de datums, of sluiten ze niet aan, dan verandert er niets', async () => {
  for (const [a, b, differs, gap] of [
    [{ rate: 8 }, { rate: 8.5 }, ['tarief']], [{}, { rate: 8.5 }, ['tarief']], [{ rate: 0 }, {}, ['tarief']], [{ agencyId: null }, {}, ['gastouderbureau']],
    [{ type: 'bso' }, {}, ['soort opvang']], [{ number: '2' }, {}, ['contractnummer']], [{ monthlyHours: 20 }, {}, ['vast aantal uren per maand']],
    [{ schedule: days('08:00') }, { schedule: days('09:00') }, ['vaste tijden']], [{ schedule: days('08:00') }, { schedule: days('08:00'), paidHolidays: true }, ['vakanties doorbetalen']],
    [{ end: '2025-12-30' }, {}, [], true],
  ]) {
    const c = await make(Y(2025, a), Y(2026, b));
    const before = await c.periods(), r = await c.merge();
    assert.deepEqual([r.merges, r.separate[0].differs, r.separate[0].gap], [[], differs, !!gap]);
    assert.deepEqual(await c.periods(), before);
    assert.equal(await c.count(0), 12);
  }
});

test('samenvoegen kan alleen als beheerder', async () => {
  const c = await make(Y(2025), Y(2026));
  await assert.rejects(c.merge({}, { ...admin, role: 'gebruiker' }), (e) => e.status === 403);
  assert.equal((await c.periods()).length, 2);
});
