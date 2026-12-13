const test = require('node:test');
const assert = require('node:assert/strict');
const b = require('../src/billing');

const D = b.DEFAULT_PRICING;
const plan = (extra = {}) => ({ ...b.EMPTY_PLAN, ...extra, pricing: { ...b.EMPTY_PLAN.pricing, ...(extra.pricing || {}) } });

test('basis: per actief kind met een maximum; zonder actieve kinderen € 0', () => {
  assert.equal(b.monthBill({ month: '2027-01', active: 0, plan: null, defaults: D }).total, 0);
  assert.equal(b.monthBill({ month: '2027-01', active: 4, plan: null, defaults: D }).total, 4);
  assert.equal(b.monthBill({ month: '2027-01', active: 14, plan: null, defaults: D }).total, 10);   // maximum
});

test('modules: vast bedrag of per kind (met maximum), alleen als ze aanstaan, gratis in de proefperiode', () => {
  const p = plan({ modules: { documenten: { on: true, trialUntil: '2027-02' }, financieel: { on: false, trialUntil: null } } });
  let r = b.monthBill({ month: '2027-02', active: 3, plan: p, defaults: D });
  assert.deepEqual(r.lines.map((l) => [l.key, l.amount, l.trial]), [['basis', 3, false], ['documenten', 0, true]]);
  r = b.monthBill({ month: '2027-03', active: 3, plan: p, defaults: D });
  assert.deepEqual(r.lines.map((l) => [l.key, l.amount]), [['basis', 3], ['documenten', 3]]);
  assert.equal(r.total, 6);
  // een module per kind met maximum
  const perKind = { ...D, modules: { ...D.modules, financieel: { model: 'kind', amount: 0.5, max: 2 } } };
  const p2 = plan({ modules: { financieel: { on: true, trialUntil: null } } });
  assert.equal(b.monthBill({ month: '2027-03', active: 3, plan: p2, defaults: perKind }).lines[1].amount, 1.5);
  assert.equal(b.monthBill({ month: '2027-03', active: 9, plan: p2, defaults: perKind }).lines[1].amount, 2);
});

test('afspraak per organisatie: eigen prijs, korting en gratis tot en met een maand', () => {
  const p = plan({ modules: { documenten: { on: true, trialUntil: null } }, pricing: { basis: { model: 'vast', amount: 5, max: null }, modules: { documenten: { model: 'vast', amount: 1, max: null } }, discountPct: 50, freeUntil: '2027-01' } });
  let r = b.monthBill({ month: '2027-01', active: 20, plan: p, defaults: D });
  assert.deepEqual([r.free, r.total, r.subtotal], [true, 0, 6]);
  r = b.monthBill({ month: '2027-02', active: 20, plan: p, defaults: D });
  assert.deepEqual([r.free, r.subtotal, r.discount, r.total], [false, 6, 3, 3]);
  assert.ok(r.lines.every((l) => l.own));
});

test('invoer controleren: prijzen, modules, korting en maanden', () => {
  assert.deepEqual(b.parsePricing({ basis: { model: 'kind', amount: '1,25', max: 12 } }).basis, { model: 'kind', amount: 1.25, max: 12 });
  assert.equal(b.parsePricing({ basis: { model: 'vast', amount: 9, max: 12 } }).basis.max, null);   // maximum alleen bij per kind
  assert.deepEqual(b.parsePricing({ basis: { model: 'kind', amount: 1 } }).modules, D.modules);   // ontbrekende modules: standaard
  for (const bad of [{ basis: { model: 'jaar', amount: 1 } }, { basis: { model: 'vast', amount: -1 } }, { basis: { model: 'vast', amount: 'x' } }, {}]) {
    assert.throws(() => b.parsePricing(bad), (e) => e.status === 400);
  }
  assert.throws(() => b.parsePlan({ modules: { onbekend: { on: true } } }), (e) => e.status === 400);
  assert.throws(() => b.parsePlan({ modules: { documenten: { on: 'ja' } } }), (e) => e.status === 400);
  assert.throws(() => b.parsePlan({ modules: { documenten: { on: true, trialUntil: '2027-13' } } }), (e) => e.status === 400);
  assert.throws(() => b.parsePlan({ pricing: { discountPct: 120 } }), (e) => e.status === 400);
  const ok = b.parsePlan({ modules: { documenten: { on: true, trialUntil: '' } }, pricing: { discountPct: '', note: '  pilot  ' } });
  assert.deepEqual(ok, { modules: { documenten: { on: true, trialUntil: null } }, pricing: { basis: null, modules: {}, discountPct: 0, freeUntil: null, note: 'pilot' } });
  assert.deepEqual(b.activeModules(ok), ['documenten']);
});
