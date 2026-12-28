const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../src/handlers');

// Kleine repository in het geheugen: alleen wat updateChild gebruikt.
function setup(contracts, dates) {
  let child = { id: 'kind0001', firstName: 'Noah', lastName: '', name: 'Noah', birthDate: null, parents: ['', ''], photo: null, holidays: [], contracts };
  const entries = dates.map(([date, contractId]) => ({ id: `${date}_${contractId}`, date, contractId, start: '08:00', end: '17:00', note: 'x' }));
  const repo = {
    getChild: async () => child, saveChild: async (c) => { child = c; }, getAgencyLinks: async () => [], listAgencies: async () => [], getCareTypes: async () => [],
    listAllEntries: async () => entries, deleteEntriesOfContracts: async () => {},
    moveEntriesById: async (m) => entries.forEach((e) => { if (m.has(e.id)) e.contractId = m.get(e.id); }),
  };
  const save = (list) => h.updateChild({ user: { email: 'a@b.nl', role: 'beheerder', instanceId: 'main' }, repo, env: {}, params: { id: child.id }, query: {}, body: { ...child, contracts: list } }).then((r) => r.jsonBody);
  return { entries, save, child: () => child };
}
const K = (id, start, end, rate = null) => ({ id, start, end, rate });

test('contract ingekort en nieuw contract met eigen tarief: latere uren gaan bij het opslaan naar het nieuwe contract', async () => {
  const s = setup([K('oud00001', '2025-01-01', '2026-12-31')], [['2026-06-30', 'oud00001'], ['2026-07-01', 'oud00001'], ['2026-12-31', 'oud00001'], ['2027-01-04', 'oud00001'], ['2026-08-01', 'ander001']]);
  const list = [K('oud00001', '2025-01-01', '2026-06-30'), K('nieuw001', '2026-07-01', '2026-12-31', 8)];
  const r = await s.save(list);
  assert.equal(Object.keys(r.movedEntries).length, 2);
  // de laatste dag van het oude contract, een dag zonder lopend contract en uren van een ander kind blijven staan
  assert.deepEqual(s.entries.map((e) => e.contractId), ['oud00001', 'nieuw001', 'nieuw001', 'oud00001', 'ander001']);
  assert.equal(s.child().movedEntries, undefined);
  assert.equal((await s.save(list)).movedEntries, undefined);   // nog een keer: niets meer te doen
});

test('lopen er die dag twee andere contracten, dan blijven de uren staan', async () => {
  const s = setup([K('oud00001', '2026-01-01', '2026-06-30')], [['2026-07-01', 'oud00001']]);
  await s.save([K('oud00001', '2026-01-01', '2026-06-30'), K('nieuw001', '2026-07-01', '2026-12-31', 8), K('nieuw002', '2026-07-01', '2026-12-31', 9)]);
  assert.equal(s.entries[0].contractId, 'oud00001');
});
