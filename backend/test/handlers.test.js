const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const h = require('../src/handlers');
const { CODE_ADMINS } = require('../src/auth');

// Draait tegen een echte Azurite (lokale Table Storage-emulator).
let azurite, repo, dir;
const env = { ALLOWED_USERS: 'mariko@voorbeeld.nl' };
const fixedUser = { email: 'mariko@voorbeeld.nl', fixed: true, platformAdmin: true, role: 'beheerder', instanceId: 'main' };
const K = (k) => ({ start: '2026-01-01', end: '2026-12-31', ...k });
const call = (fn, extra = {}) => fn({ user: fixedUser, repo, env, params: {}, query: {}, ...extra });

const waitForPort = (port) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 20000;
  (function try_() {
    const s = net.connect(port, '127.0.0.1').once('connect', () => { s.destroy(); resolve(); })
      .once('error', () => { s.destroy(); Date.now() > deadline ? reject(new Error('Azurite start niet')) : setTimeout(try_, 200); });
  })();
})

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', '10112', '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(10112);
  repo = createRepo(`DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;TableEndpoint=http://127.0.0.1:10112/devstoreaccount1;`);
  await repo.saveOrganisation({ id: 'main', name: 'Gastouder Mariko', createdAt: '2026-01-01' });
});
test.after(() => { azurite.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('kind + contracten aanmaken en teruglezen', async () => {
  const res = await call(h.createChild, { body: { name: ' Noah ', contracts: [K({ rate: 8.5, number: ' 123 ' })] } });
  assert.equal(res.status, 201);
  assert.equal(res.jsonBody.name, 'Noah');
  assert.ok(res.jsonBody.contracts[0].id);
  assert.equal(res.jsonBody.contracts[0].number, '123');
  assert.equal(res.jsonBody.firstName, 'Noah');
  const list = await call(h.listChildren);
  assert.equal(list.jsonBody.length, 1);
  assert.equal(list.jsonBody[0].contracts[0].rate, 8.5);
});

test('uren: toevoegen, per maand ophalen, verwijderen', async () => {
  const [child] = (await call(h.listChildren)).jsonBody;
  const contractId = child.contracts[0].id;
  const body = { date: '2026-10-21', contractId, start: '08:00', end: '17:00', note: 'x' };
  const created = (await call(h.createEntry, { body })).jsonBody;
  await call(h.createEntry, { body: { ...body, date: '2026-11-01' } });
  await call(h.createEntry, { body: { ...body, date: '2026-09-30' } });

  const okt = (await call(h.listEntries, { query: { month: '2026-10' } })).jsonBody;
  assert.equal(okt.length, 1);
  assert.deepEqual(okt[0], created);

  assert.equal((await call(h.deleteEntry, { params: { id: created.id } })).status, 204);
  assert.equal((await call(h.listEntries, { query: { month: '2026-10' } })).jsonBody.length, 0);
});

test('uren: bewerken (ook van datum) en meerdere tegelijk toevoegen', async () => {
  const [child] = (await call(h.listChildren)).jsonBody;
  const contractId = child.contracts[0].id;
  const base = { contractId, start: '08:00', end: '12:00', note: '' };
  const batch = (await call(h.createEntries, { body: { entries: [{ ...base, date: '2027-05-03' }, { ...base, date: '2027-05-04', start: '09:00' }] } })).jsonBody.entries;
  assert.equal(batch.length, 2);
  assert.equal((await call(h.listEntries, { query: { month: '2027-05' } })).jsonBody.length, 2);
  // bewerken: tijd en opmerking, zelfde id
  const upd = (await call(h.updateEntry, { params: { id: batch[0].id }, body: { ...base, date: '2027-05-03', end: '13:30', note: 'langer' } })).jsonBody;
  assert.equal(upd.id, batch[0].id);
  assert.equal(upd.end, '13:30');
  assert.equal(upd.note, 'langer');
  // bewerken met andere datum: nieuw id, oude weg
  const moved = (await call(h.updateEntry, { params: { id: batch[1].id }, body: { ...base, date: '2027-06-01' } })).jsonBody;
  assert.notEqual(moved.id, batch[1].id);
  assert.ok(moved.id.startsWith('2027-06-01_'));
  const mei = (await call(h.listEntries, { query: { month: '2027-05' } })).jsonBody;
  assert.deepEqual(mei.map((e) => e.id), [batch[0].id]);
  assert.equal((await call(h.listEntries, { query: { month: '2027-06' } })).jsonBody.length, 1);
  // fouten
  await assert.rejects(call(h.updateEntry, { params: { id: '2027-05-09_zzzzzz' }, body: { ...base, date: '2027-05-09' } }), { status: 404 });
  await assert.rejects(call(h.updateEntry, { params: { id: batch[0].id }, body: { ...base, date: '2027-05-03', end: '07:00' } }), { status: 400 });
  await assert.rejects(call(h.updateEntry, { params: { id: batch[0].id }, body: { ...base, date: '2027-05-03', contractId: 'bestaatniet' } }), { status: 400 });
  await assert.rejects(call(h.createEntries, { body: { entries: [] } }), { status: 400 });
  await assert.rejects(call(h.createEntries, { body: { entries: [{ ...base, date: '2027-05-05' }, { ...base, date: 'kapot' }] } }), { status: 400 });
  assert.equal((await call(h.listEntries, { query: { month: '2027-05' } })).jsonBody.length, 1);   // niets half opgeslagen
  for (const e of [batch[0], moved]) await call(h.deleteEntry, { params: { id: e.id } });
});

test('validatie', async () => {
  const [child] = (await call(h.listChildren)).jsonBody;
  const ok = { date: '2026-10-21', contractId: child.contracts[0].id, start: '08:00', end: '17:00' };
  for (const bad of [
    { ...ok, date: '2026-02-30' }, { ...ok, start: '9:00' }, { ...ok, end: '07:00' },
    { ...ok, contractId: 'bestaatniet' }, { ...ok, end: '08:00' },
  ]) await assert.rejects(call(h.createEntry, { body: bad }), { status: 400 });
  await assert.rejects(call(h.createChild, { body: { name: '  ' } }), { status: 400 });
  await assert.rejects(call(h.createChild, { body: { name: 'A', contracts: [K({ rate: -1 })] } }), { status: 400 });
  await assert.rejects(call(h.listEntries, { query: { month: '2026-13' } }), { status: 400 });
});

test('contract verwijderen en kind verwijderen nemen uren mee', async () => {
  const child = (await call(h.createChild, { body: { name: 'Sam', contracts: [K({ rate: 9 }), K({ rate: 10 })] } })).jsonBody;
  const [a, b] = child.contracts;
  const base = { date: '2026-12-01', start: '08:00', end: '12:00' };
  await call(h.createEntry, { body: { ...base, contractId: a.id } });
  await call(h.createEntry, { body: { ...base, contractId: b.id } });

  await call(h.updateChild, { params: { id: child.id }, body: { name: 'Sam', contracts: [b] } });
  let left = (await call(h.listEntries, { query: { month: '2026-12' } })).jsonBody;
  assert.deepEqual(left.map((e) => e.contractId), [b.id]);

  await call(h.deleteChild, { params: { id: child.id } });
  left = (await call(h.listEntries, { query: { month: '2026-12' } })).jsonBody;
  assert.equal(left.length, 0);
  await assert.rejects(call(h.updateChild, { params: { id: child.id }, body: { name: 'x' } }), { status: 404 });
});

test('contract zonder tarief gebruikt het algemene tarief (rate = null)', async () => {
  const res = await call(h.createChild, { body: { name: 'Lisa', contracts: [K({ rate: '' }), K({ rate: 9.456 })] } });
  assert.deepEqual(res.jsonBody.contracts.map((k) => k.rate), [null, 9.46]);
  await call(h.deleteChild, { params: { id: res.jsonBody.id } });
});

test('algemene tarieven: opslaan, sorteren, open einddatum', async () => {
  const body = { rates: [{ from: '2027-01-01', to: null, rate: 9 }, { from: '2026-01-01', to: '2026-12-31', rate: '8.5' }] };
  const res = await call(h.putRates, { body });
  assert.deepEqual(res.jsonBody.rates.map((r) => [r.from, r.to, r.rate]), [['2026-01-01', '2026-12-31', 8.5], ['2027-01-01', null, 9]]);
  const settings = (await call(h.getSettings)).jsonBody;
  assert.equal(settings.rates.length, 2);
  assert.deepEqual(settings.fixedUsers, [...CODE_ADMINS, 'mariko@voorbeeld.nl']);
  assert.equal(settings.me, 'mariko@voorbeeld.nl');
});

test('algemene tarieven: validatie en overlap', async () => {
  const r = (from, to, rate = 8) => ({ from, to, rate });
  for (const rates of [
    [r('2026-02-30', null)], [r('2026-05-01', '2026-04-01')], [r('2026-01-01', '2026-12-31', -1)],
    [r('2026-01-01', '2026-06-30'), r('2026-06-30', null)],   // overlap op 30 juni
    [r('2026-01-01', null), r('2027-01-01', null)],           // eerste is open einde
  ]) await assert.rejects(call(h.putRates, { body: { rates } }), { status: 400 });
  await assert.rejects(call(h.putRates, { body: {} }), { status: 400 });
});

test('gebruikers: toevoegen, normaliseren, vaste gebruikers niet dubbel', async () => {
  const res = await call(h.putUsers, { body: { users: [' Partner@Voorbeeld.nl ', 'partner@voorbeeld.nl', 'mariko@voorbeeld.nl'] } });
  assert.deepEqual(res.jsonBody.users, ['partner@voorbeeld.nl']);
  assert.deepEqual(await repo.getUsers(), ['partner@voorbeeld.nl']);
  await assert.rejects(call(h.putUsers, { body: { users: ['geen-adres'] } }), { status: 400 });
});

test('gebruikers: een toegevoegde gebruiker kan zichzelf niet verwijderen', async () => {
  const partner = { email: 'partner@voorbeeld.nl', fixed: false, role: 'beheerder', instanceId: 'main' };
  await assert.rejects(h.putUsers({ user: partner, repo, env, body: { users: [] } }), { status: 400, message: 'Je kunt jezelf niet verwijderen.' });
  // anderen verwijderen of zichzelf behouden mag wel
  const ok = await h.putUsers({ user: partner, repo, env, body: { users: ['partner@voorbeeld.nl', 'extra@voorbeeld.nl'] } });
  assert.equal(ok.jsonBody.users.length, 2);
  // een vaste gebruiker mag de lijst leegmaken
  assert.deepEqual((await call(h.putUsers, { body: { users: [] } })).jsonBody.users, []);
});

test('contract: periode verplicht, vaste uren en vaste tijden', async () => {
  const mk = (k) => call(h.createChild, { body: { name: 'Vast', contracts: [{ rate: '', ...k }] } });
  const ok = (await mk({ start: '2026-01-01', end: '2026-12-31', monthlyHours: '80' })).jsonBody.contracts[0];
  assert.deepEqual([ok.monthlyHours, ok.start, ok.end, ok.schedule], [80, '2026-01-01', '2026-12-31', null]);
  const rounded = (await mk({ start: '2026-03-01', end: '2026-03-31', monthlyHours: 40.256 })).jsonBody.contracts[0];
  assert.equal(rounded.monthlyHours, 40.26);
  const none = (await mk({ start: '2026-03-01', end: '2026-03-31', monthlyHours: 0 })).jsonBody.contracts[0];
  assert.equal(none.monthlyHours, null);
  // start en einde zijn verplicht en moeten kloppen
  await assert.rejects(mk({}), { status: 400 });
  await assert.rejects(mk({ start: '2026-01-01' }), { status: 400 });
  await assert.rejects(mk({ end: '2026-01-01' }), { status: 400 });
  await assert.rejects(mk({ start: '2026-05-02', end: '2026-05-01' }), { status: 400 });
  await assert.rejects(mk({ start: '2026-02-30', end: '2026-03-01' }), { status: 400 });
  await assert.rejects(mk({ start: '2026-01-01', end: '2026-12-31', monthlyHours: 800 }), { status: 400 });
  // vaste tijden: alleen geopende dagen tellen; alles gesloten = geen vaste tijden
  const closed = { open: false, from: null, to: null };
  const mon = { open: true, from: '08:00', to: '17:00' };
  const withTimes = (await mk({ start: '2026-01-01', end: '2026-12-31', schedule: [mon, closed, closed, closed, closed, closed, closed] })).jsonBody.contracts[0];
  assert.deepEqual(withTimes.schedule[0], mon);
  const allClosed = (await mk({ start: '2026-01-01', end: '2026-12-31', schedule: Array(7).fill(closed) })).jsonBody.contracts[0];
  assert.equal(allClosed.schedule, null);
  await assert.rejects(mk({ start: '2026-01-01', end: '2026-12-31', schedule: [{ open: true, from: '17:00', to: '08:00' }, ...Array(6).fill(closed)] }), { status: 400 });
  await assert.rejects(mk({ start: '2026-01-01', end: '2026-12-31', schedule: [mon] }), { status: 400 });
});

test('kind: gegevens, ouders, vakanties', async () => {
  const body = {
    firstName: ' Emma ', lastName: 'de Vries', birthDate: '2022-03-04', parents: [' Anna ', 'Piet', 'derde'],
    contracts: [K({})],
    holidays: [{ from: '2026-08-01', to: '2026-08-15' }, { from: '2026-02-14', to: '2026-02-22' }],
  };
  const c = (await call(h.createChild, { body })).jsonBody;
  assert.deepEqual([c.firstName, c.lastName, c.name, c.birthDate], ['Emma', 'de Vries', 'Emma de Vries', '2022-03-04']);
  assert.deepEqual(c.parents, ['Anna', 'Piet']);
  assert.deepEqual(c.holidays.map((x) => [x.from, x.to]), [['2026-02-14', '2026-02-22'], ['2026-08-01', '2026-08-15']]);
  // opslaan en teruglezen
  const again = (await call(h.listChildren)).jsonBody.find((x) => x.id === c.id);
  assert.deepEqual(again, c);
  // optionele velden mogen leeg
  const min = (await call(h.createChild, { body: { firstName: 'Lars' } })).jsonBody;
  assert.deepEqual([min.name, min.birthDate, min.parents, min.holidays, min.contracts], ['Lars', null, ['', ''], [], []]);
  // validatie
  const bad = (b) => assert.rejects(call(h.createChild, { body: b }), { status: 400 });
  await bad({ firstName: ' ' });
  await bad({ firstName: 'A', birthDate: '2022-02-30' });
  await bad({ firstName: 'A', birthDate: '2999-01-01' });
  await bad({ firstName: 'A', holidays: [{ from: '2026-08-15', to: '2026-08-01' }] });
  await bad({ firstName: 'A', holidays: [{ from: '2026-08-15' }] });
  await call(h.deleteChild, { params: { id: c.id } });
  await call(h.deleteChild, { params: { id: min.id } });
});

test('openingstijden: standaard, opslaan en validatie', async () => {
  let s = (await call(h.getSettings)).jsonBody.opening;
  assert.equal(s.factor, 1);
  assert.equal(s.days.length, 7);
  const days = s.days.map((d, i) => (i === 5 ? { open: true, from: '08:00', to: '12:00' } : d));
  const res = await call(h.putOpening, { body: { days, factor: '2' } });
  assert.equal(res.jsonBody.opening.factor, 2);
  s = (await call(h.getSettings)).jsonBody.opening;
  assert.deepEqual(s.days[5], { open: true, from: '08:00', to: '12:00' });
  assert.deepEqual(s.days[6], { open: false, from: null, to: null });
  const bad = (b) => assert.rejects(call(h.putOpening, { body: b }), { status: 400 });
  await bad({ days, factor: -1 });
  await bad({ days, factor: 11 });
  await bad({ days, factor: 'abc' });
  await bad({ days: days.slice(0, 6), factor: 2 });
  await bad({ days: days.map((d, i) => (i === 0 ? { open: true, from: '18:00', to: '07:00' } : d)), factor: 2 });
  await bad({ days: days.map((d, i) => (i === 0 ? { open: true, from: '7:00', to: '18:00' } : d)), factor: 2 });
});

test('contract: alleen de periode is verplicht; naam, nummer, uren en tijden zijn optioneel; vakanties doorbetalen staat standaard uit', async () => {
  const mk = (k) => call(h.createChild, { body: { firstName: 'Opt', contracts: [k] } });
  const min = (await mk({ start: '2026-01-01', end: '2026-12-31' })).jsonBody;
  const c = min.contracts[0];
  assert.deepEqual([c.number, c.rate, c.monthlyHours, c.schedule, c.paidHolidays], ['', null, null, null, false]);
  assert.equal('name' in c, false);   // een oude contractnaam wordt niet meer bewaard
  const named = (await mk({ name: 'oud', start: '2026-01-01', end: '2026-12-31' })).jsonBody.contracts[0];
  assert.equal('name' in named, false);
  // doorbetalen: alleen een echte true telt
  const paid = (await mk({ start: '2026-01-01', end: '2026-12-31', paidHolidays: true })).jsonBody.contracts[0];
  const notPaid = (await mk({ start: '2026-01-01', end: '2026-12-31', paidHolidays: 'ja' })).jsonBody.contracts[0];
  assert.deepEqual([paid.paidHolidays, notPaid.paidHolidays], [true, false]);
  // foutmeldingen noemen het contractnummer in de lijst
  await assert.rejects(call(h.createChild, { body: { firstName: 'X', contracts: [{ start: '2026-01-01', end: '2026-12-31' }, { start: '2026-01-01' }] } }),
    (e) => e.status === 400 && e.message.startsWith('Contract 2:'));
  await call(h.deleteChild, { params: { id: min.id } });
});

test('eigen kinderen: opslaan, sorteren op geboortedatum, validatie', async () => {
  const res = await call(h.putOwnChildren, { body: { ownChildren: [{ firstName: ' Sam ', birthDate: '2021-05-06' }, { firstName: 'Noor', birthDate: '2016-01-02' }] } });
  assert.deepEqual(res.jsonBody.ownChildren.map((c) => [c.firstName, c.birthDate]), [['Noor', '2016-01-02'], ['Sam', '2021-05-06']]);
  assert.ok(res.jsonBody.ownChildren.every((c) => c.id));
  assert.deepEqual((await call(h.getSettings)).jsonBody.ownChildren, res.jsonBody.ownChildren);
  const bad = (list) => assert.rejects(call(h.putOwnChildren, { body: { ownChildren: list } }), { status: 400 });
  await bad([{ firstName: ' ', birthDate: '2021-05-06' }]);
  await bad([{ firstName: 'A' }]);
  await bad([{ firstName: 'A', birthDate: '2021-02-30' }]);
  await bad([{ firstName: 'A', birthDate: '2999-01-01' }]);
  await assert.rejects(call(h.putOwnChildren, { body: {} }), { status: 400 });
  // leeg maken mag
  assert.deepEqual((await call(h.putOwnChildren, { body: { ownChildren: [] } })).jsonBody.ownChildren, []);
});

test('vakantie van de gastouder: opslaan, sorteren, validatie, leeg maken', async () => {
  const res = await call(h.putVacations, { body: { vacations: [{ from: '2026-12-24', to: '2027-01-02', note: ' Kerst ' }, { from: '2026-07-01', to: '2026-07-14' }] } });
  assert.deepEqual(res.jsonBody.vacations.map((x) => [x.from, x.to, x.note]), [['2026-07-01', '2026-07-14', ''], ['2026-12-24', '2027-01-02', 'Kerst']]);
  assert.ok(res.jsonBody.vacations.every((x) => x.id));
  assert.deepEqual((await call(h.getSettings)).jsonBody.vacations, res.jsonBody.vacations);
  const bad = (list) => assert.rejects(call(h.putVacations, { body: { vacations: list } }), { status: 400 });
  await bad([{ from: '2026-07-10', to: '2026-07-01' }]);
  await bad([{ from: '2026-07-10' }]);
  await bad([{ from: '2026-02-30', to: '2026-03-01' }]);
  await assert.rejects(call(h.putVacations, { body: {} }), { status: 400 });
  assert.deepEqual((await call(h.putVacations, { body: { vacations: [] } })).jsonBody.vacations, []);
});

test('begindatum gastouder: instellen, wissen, validatie; uren ervoor worden genegeerd', async () => {
  assert.equal((await call(h.getSettings)).jsonBody.startDate, null);
  const [child] = (await call(h.listChildren)).jsonBody;
  const contractIdForStartTest = child.contracts[0].id;
  await call(h.createEntry, { body: { date: '2027-03-02', contractId: contractIdForStartTest, start: '08:00', end: '12:00' } });
  await call(h.createEntry, { body: { date: '2027-03-20', contractId: contractIdForStartTest, start: '08:00', end: '12:00' } });
  assert.equal((await call(h.listEntries, { query: { month: '2027-03' } })).jsonBody.length, 2);
  assert.equal((await call(h.putStartDate, { body: { startDate: '2027-03-10' } })).jsonBody.startDate, '2027-03-10');
  assert.equal((await call(h.getSettings)).jsonBody.startDate, '2027-03-10');
  assert.deepEqual((await call(h.listEntries, { query: { month: '2027-03' } })).jsonBody.map((e) => e.date), ['2027-03-20']);
  assert.equal((await call(h.listEntries, { query: { month: '2027-02' } })).jsonBody.length, 0);
  await assert.rejects(call(h.createEntry, { body: { date: '2027-03-09', contractId: contractIdForStartTest, start: '08:00', end: '09:00' } }), { status: 400 });
  await call(h.createEntry, { body: { date: '2027-03-10', contractId: contractIdForStartTest, start: '08:00', end: '09:00' } });
  await assert.rejects(call(h.putStartDate, { body: { startDate: '2027-02-30' } }), { status: 400 });
  await assert.rejects(call(h.putStartDate, { body: {} }), { status: 400 });
  assert.equal((await call(h.putStartDate, { body: { startDate: null } })).jsonBody.startDate, null);
  assert.equal((await call(h.listEntries, { query: { month: '2027-03' } })).jsonBody.length, 3);   // de ingevulde uren bleven bewaard
});

// --- Lokale accounts ---
const admin = { email: 'mariko@voorbeeld.nl', kind: 'microsoft', fixed: true, platformAdmin: true, role: 'beheerder', instanceId: 'main' };   // beheerder van main en platformbeheerder
const PW = 'koekjes-tomaat-fiets-42';
const hdr = (cookie) => ({ get: (n) => (n === 'cookie' ? cookie : null) });
const cookieOf = (res) => `${res.cookies[0].name}=${res.cookies[0].value}`;
const { authorizeSession } = require('../src/auth');
const P = require('../src/passwords');

async function newAccount(email) {
  const r = await h.createAccount({ user: admin, repo, body: { email, name: 'Test' } });
  return r.jsonBody;
}

test('account aanmaken: tijdelijk wachtwoord wordt niet leesbaar opgeslagen', async () => {
  const { tempPassword, account } = await newAccount('Lokaal1@Voorbeeld.nl');
  assert.equal(account.email, 'lokaal1@voorbeeld.nl');
  assert.equal(account.mustChange, true);
  const stored = await repo.getAccount('lokaal1@voorbeeld.nl');
  assert.ok(stored.passwordHash.startsWith('scrypt$'));
  assert.ok(!JSON.stringify(stored).includes(tempPassword));
  await assert.rejects(h.createAccount({ user: admin, repo, body: { email: 'lokaal1@voorbeeld.nl' } }), { status: 409 });
});

test('accountbeheer is niet voor gebruikers', async () => {
  await assert.rejects(h.listAccounts({ user: { ...admin, role: 'gebruiker' }, repo }), { status: 403 });
  await assert.rejects(h.createAccount({ user: { kind: 'local', role: 'gebruiker', instanceId: 'main' }, repo, body: { email: 'x@y.nl' } }), { status: 403 });
});

test('inloggen, sessie, wachtwoord wijzigen en uitloggen', async () => {
  const { tempPassword } = await newAccount('lokaal2@voorbeeld.nl');
  const res = await h.login({ repo, body: { email: 'lokaal2@voorbeeld.nl', password: tempPassword } });
  assert.equal(res.jsonBody.mustChange, true);
  assert.equal(res.cookies[0].httpOnly, true);
  assert.equal(res.cookies[0].sameSite, 'Strict');
  const token = res.cookies[0].value;
  // Alleen de hash van de sessiesleutel staat in de opslag
  assert.ok(await repo.getSession(P.hashToken(token)));
  assert.equal(await repo.getSession(token), undefined ?? null);
  const user = await authorizeSession(hdr(cookieOf(res)), 'GET', repo);
  assert.equal(user.kind, 'local');
  assert.equal(user.mustChange, true);

  await assert.rejects(h.changePassword({ user, repo, body: { current: 'fout', next: PW } }), { status: 400 });
  await assert.rejects(h.changePassword({ user, repo, body: { current: tempPassword, next: 'kort' } }), { status: 400 });
  await h.changePassword({ user, repo, body: { current: tempPassword, next: PW } });
  assert.equal((await repo.getAccount('lokaal2@voorbeeld.nl')).mustChange, false);
  await assert.rejects(h.login({ repo, body: { email: 'lokaal2@voorbeeld.nl', password: tempPassword } }), { status: 401 });

  const second = await h.login({ repo, body: { email: 'lokaal2@voorbeeld.nl', password: PW } });
  const out = await h.logout({ repo, headers: hdr(cookieOf(second)) });
  assert.equal(out.cookies[0].maxAge, 0);
  await assert.rejects(authorizeSession(hdr(cookieOf(second)), 'GET', repo), { status: 401 });
});

test('wachtwoord wijzigen beëindigt andere sessies', async () => {
  const { tempPassword } = await newAccount('lokaal3@voorbeeld.nl');
  const a = await h.login({ repo, body: { email: 'lokaal3@voorbeeld.nl', password: tempPassword } });
  const b = await h.login({ repo, body: { email: 'lokaal3@voorbeeld.nl', password: tempPassword } });
  const user = await authorizeSession(hdr(cookieOf(a)), 'GET', repo);
  await h.changePassword({ user, repo, body: { current: tempPassword, next: PW } });
  await authorizeSession(hdr(cookieOf(a)), 'GET', repo);
  await assert.rejects(authorizeSession(hdr(cookieOf(b)), 'GET', repo), { status: 401 });
});

test('verlopen sessie wordt geweigerd', async () => {
  const { tempPassword } = await newAccount('lokaal4@voorbeeld.nl');
  const res = await h.login({ repo, body: { email: 'lokaal4@voorbeeld.nl', password: tempPassword } });
  const later = new Date(Date.now() + 8 * 86400000);
  await assert.rejects(authorizeSession(hdr(cookieOf(res)), 'GET', repo, later), { status: 401 });
});

test('blokkade na vijf mislukte pogingen, ook voor onbekende adressen', async () => {
  const { tempPassword } = await newAccount('lokaal5@voorbeeld.nl');
  for (let i = 0; i < 5; i++) await assert.rejects(h.login({ repo, body: { email: 'lokaal5@voorbeeld.nl', password: 'fout' } }), { status: 401 });
  await assert.rejects(h.login({ repo, body: { email: 'lokaal5@voorbeeld.nl', password: tempPassword } }), { status: 429 });
  const later = new Date(Date.now() + 16 * 60000);
  assert.equal((await h.login({ repo, body: { email: 'lokaal5@voorbeeld.nl', password: tempPassword }, now: later })).status, 200);
  for (let i = 0; i < 5; i++) await assert.rejects(h.login({ repo, body: { email: 'bestaat-niet@voorbeeld.nl', password: 'fout' } }), { status: 401 });
  await assert.rejects(h.login({ repo, body: { email: 'bestaat-niet@voorbeeld.nl', password: 'fout' } }), { status: 429 });
});

test('reset geeft nieuw tijdelijk wachtwoord en beëindigt sessies; verwijderen ruimt op', async () => {
  const { tempPassword } = await newAccount('lokaal6@voorbeeld.nl');
  const res = await h.login({ repo, body: { email: 'lokaal6@voorbeeld.nl', password: tempPassword } });
  const r = await h.resetAccount({ user: admin, repo, params: { email: 'lokaal6%40voorbeeld.nl' } });
  assert.notEqual(r.jsonBody.tempPassword, tempPassword);
  assert.equal((await repo.getAccount('lokaal6@voorbeeld.nl')).mustChange, true);
  await assert.rejects(authorizeSession(hdr(cookieOf(res)), 'GET', repo), { status: 401 });
  await h.login({ repo, body: { email: 'lokaal6@voorbeeld.nl', password: r.jsonBody.tempPassword } });
  assert.equal((await h.deleteAccount({ user: admin, repo, params: { email: 'lokaal6@voorbeeld.nl' } })).status, 204);
  await assert.rejects(h.login({ repo, body: { email: 'lokaal6@voorbeeld.nl', password: r.jsonBody.tempPassword } }), { status: 401 });
  const list = (await h.listAccounts({ user: admin, repo })).jsonBody;
  assert.ok(list.every((a) => !('passwordHash' in a)));
});

// --- Tweestapsverificatie ---
const T = require('../src/totp');
const tenv = { TOTP_KEY: 'test-sleutel' };

async function localUser(email) {
  const { tempPassword } = await newAccount(email);
  const login = await h.login({ repo, env: tenv, body: { email, password: tempPassword } });
  const user = await authorizeSession(hdr(cookieOf(login)), 'GET', repo);
  await h.changePassword({ user, repo, body: { current: tempPassword, next: PW } });
  return { user, email };
}

test('2FA instellen: geheim versleuteld, herstelcodes alleen als hash', async () => {
  const { user, email } = await localUser('mfa1@voorbeeld.nl');
  await assert.rejects(h.totpStart({ user, repo, env: tenv, body: { password: 'fout' } }), { status: 400 });
  const start = (await h.totpStart({ user, repo, env: tenv, body: { password: PW } })).jsonBody;
  assert.match(start.uri, /^otpauth:\/\/totp\//);
  await assert.rejects(h.totpEnable({ user, repo, env: tenv, body: { code: '000000' } }), { status: 400 });
  const now = new Date();
  const code = T.code(start.secret, Math.floor(now.getTime() / 30000));
  const { recoveryCodes } = (await h.totpEnable({ user, repo, env: tenv, body: { code }, now })).jsonBody;
  assert.equal(recoveryCodes.length, 8);
  const stored = await repo.getAccount(email);
  const dump = JSON.stringify(stored);
  assert.ok(!dump.includes(start.secret));
  for (const c of recoveryCodes) assert.ok(!dump.includes(c));
  assert.equal(T.decrypt(stored.totpSecret, tenv), start.secret);
  await assert.rejects(h.totpStart({ user, repo, env: tenv, body: { password: PW } }), { status: 409 });
});

test('inloggen met 2FA: zonder code geen sessie, code één keer bruikbaar, herstelcode eenmalig', async () => {
  const { user, email } = await localUser('mfa2@voorbeeld.nl');
  const start = (await h.totpStart({ user, repo, env: tenv, body: { password: PW } })).jsonBody;
  const t0 = new Date();
  const step = Math.floor(t0.getTime() / 30000);
  const { recoveryCodes } = (await h.totpEnable({ user, repo, env: tenv, body: { code: T.code(start.secret, step) }, now: t0 })).jsonBody;

  const first = await h.login({ repo, env: tenv, body: { email, password: PW }, now: t0 });
  assert.equal(first.jsonBody.mfaRequired, true);
  assert.equal(first.cookies, undefined);
  const ticket = first.jsonBody.ticket;
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket: 'troep', code: '123456' } }), { status: 401 });
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: '000000' }, now: t0 }), { status: 401 });
  // De code waarmee 2FA is ingesteld is al gebruikt en werkt niet nog eens; de volgende tijdstap wel.
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: T.code(start.secret, step) }, now: t0 }), { status: 401 });
  const t1 = new Date(t0.getTime() + 30000);
  const ok = await h.loginMfa({ repo, env: tenv, body: { ticket, code: T.code(start.secret, step + 1) }, now: t1 });
  assert.equal(ok.status, 200);
  assert.ok(ok.cookies[0].value);
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: T.code(start.secret, step + 1) }, now: t1 }), { status: 401 });

  // herstelcode: werkt één keer
  const again = (await h.login({ repo, env: tenv, body: { email, password: PW }, now: t1 })).jsonBody.ticket;
  const rec = await h.loginMfa({ repo, env: tenv, body: { ticket: again, code: recoveryCodes[0].toUpperCase() }, now: t1 });
  assert.equal(rec.jsonBody.recoveryCodesLeft, 7);
  const again2 = (await h.login({ repo, env: tenv, body: { email, password: PW }, now: t1 })).jsonBody.ticket;
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket: again2, code: recoveryCodes[0] }, now: t1 }), { status: 401 });
});

test('2FA: te veel foute codes blokkeren; verlopen ticket werkt niet', async () => {
  const { user, email } = await localUser('mfa3@voorbeeld.nl');
  const start = (await h.totpStart({ user, repo, env: tenv, body: { password: PW } })).jsonBody;
  const t0 = new Date();
  await h.totpEnable({ user, repo, env: tenv, body: { code: T.code(start.secret, Math.floor(t0.getTime() / 30000)) }, now: t0 });
  const ticket = (await h.login({ repo, env: tenv, body: { email, password: PW }, now: t0 })).jsonBody.ticket;
  for (let i = 0; i < 5; i++) await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: '000000' }, now: t0 }), { status: 401 });
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: '000000' }, now: t0 }), { status: 429 });
  await assert.rejects(h.loginMfa({ repo, env: tenv, body: { ticket, code: '000000' }, now: new Date(t0.getTime() + 6 * 60000) }), { status: 401 });
});

test('2FA uitzetten vraagt wachtwoord en code; reset door beheerder zet 2FA ook uit', async () => {
  const { user, email } = await localUser('mfa4@voorbeeld.nl');
  const start = (await h.totpStart({ user, repo, env: tenv, body: { password: PW } })).jsonBody;
  const t0 = new Date();
  const step = Math.floor(t0.getTime() / 30000);
  await h.totpEnable({ user, repo, env: tenv, body: { code: T.code(start.secret, step) }, now: t0 });
  await assert.rejects(h.totpDisable({ user, repo, env: tenv, body: { password: PW, code: '000000' }, now: t0 }), { status: 400 });
  await h.totpDisable({ user, repo, env: tenv, body: { password: PW, code: T.code(start.secret, step + 1) }, now: new Date(t0.getTime() + 30000) });
  assert.equal((await repo.getAccount(email)).totpSecret, '');
  // opnieuw aanzetten en dan resetten
  const s2 = (await h.totpStart({ user, repo, env: tenv, body: { password: PW } })).jsonBody;
  await h.totpEnable({ user, repo, env: tenv, body: { code: T.code(s2.secret, step + 2) }, now: new Date(t0.getTime() + 60000) });
  assert.ok((await repo.getAccount(email)).totpSecret);
  await h.resetAccount({ user: admin, repo, params: { email } });
  assert.equal((await repo.getAccount(email)).totpSecret, '');
});

// --- Rollen ---
const asRole = (role) => ({ email: 'rol@voorbeeld.nl', kind: 'local', role, instanceId: 'main' });

test('gebruiker: uren en lezen mag, wijzigen van kinderen en instellingen niet', async () => {
  const u = asRole('gebruiker');
  const call2 = (fn, extra = {}) => fn({ user: u, repo, env, params: {}, query: {}, ...extra });
  assert.equal((await call2(h.listChildren)).status, 200);
  assert.equal((await call2(h.listEntries, { query: { month: '2026-01' } })).status, 200);
  const s = (await call2(h.getSettings)).jsonBody;
  assert.deepEqual(s.users, []);
  assert.deepEqual(s.fixedUsers, []);
  assert.equal(s.runtime, undefined);
  for (const [fn, extra] of [[h.createChild, { body: { firstName: 'X', contracts: [K()] } }], [h.updateChild, { params: { id: 'x' }, body: {} }], [h.deleteChild, { params: { id: 'x' } }],
    [h.putRates, { body: { rates: [] } }], [h.putOpening, { body: {} }], [h.putOwnChildren, { body: { ownChildren: [] } }], [h.putVacations, { body: { vacations: [] } }], [h.putStartDate, { body: { startDate: null } }], [h.putUsers, { body: { users: [] } }]]) {
    await assert.rejects(call2(fn, extra), { status: 403 });
  }
});

test('beheerder ziet de gebruikerslijsten en technische info', async () => {
  const u = asRole('beheerder');
  const s = (await h.getSettings({ user: u, repo, env })).jsonBody;
  assert.deepEqual(s.fixedUsers, [...CODE_ADMINS, 'mariko@voorbeeld.nl']);
  assert.ok(s.runtime);
});

test('account aanmaken met rol (standaard gebruiker) en rol wijzigen', async () => {
  const a = (await h.createAccount({ user: admin, repo, body: { email: 'rol1@voorbeeld.nl' } })).jsonBody;
  assert.equal(a.account.role, 'gebruiker');
  assert.equal(a.existing, false);
  const b = (await h.createAccount({ user: admin, repo, body: { email: 'rol2@voorbeeld.nl', role: 'beheerder' } })).jsonBody;
  assert.equal(b.account.role, 'beheerder');
  await assert.rejects(h.createAccount({ user: admin, repo, body: { email: 'rol3@voorbeeld.nl', role: 'god' } }), { status: 400 });
  await assert.rejects(h.createAccount({ user: admin, repo, body: { email: 'rol3@voorbeeld.nl', role: 'admin' } }), { status: 400 });   // admin is geen rol in een organisatie

  const login = await h.login({ repo, env: tenv, body: { email: 'rol1@voorbeeld.nl', password: a.tempPassword } });
  const sess = await authorizeSession(hdr(cookieOf(login)), 'GET', repo);
  assert.equal(sess.role, 'gebruiker');
  assert.equal(sess.instanceId, 'main');
  await assert.rejects(h.setAccountRole({ user: { ...admin, role: 'gebruiker' }, repo, params: { email: 'rol1@voorbeeld.nl' }, body: { role: 'beheerder' } }), { status: 403 });
  const r = await h.setAccountRole({ user: admin, repo, params: { email: 'rol1%40voorbeeld.nl' }, body: { role: 'beheerder' } });
  assert.equal(r.jsonBody.role, 'beheerder');
  assert.equal((await authorizeSession(hdr(cookieOf(login)), 'GET', repo)).role, 'beheerder');   // geldt meteen, zonder opnieuw inloggen
  await assert.rejects(h.setAccountRole({ user: admin, repo, params: { email: 'rol1@voorbeeld.nl' }, body: { role: 'x' } }), { status: 400 });
  await assert.rejects(h.setAccountRole({ user: admin, repo, params: { email: 'nietbestaand@voorbeeld.nl' }, body: { role: 'gebruiker' } }), { status: 404 });
});

test('me geeft rol en rechten', async () => {
  const r = (await h.me({ user: { ...asRole('gebruiker'), name: 'x', mustChange: false } })).jsonBody;
  assert.equal(r.role, 'gebruiker');
  assert.ok(r.permissions.includes('entries:write'));
  assert.ok(!r.permissions.includes('settings:write'));
});

// --- Beheerder beheert lokale accounts, binnen de eigen organisatie ---
const beheerder = { email: 'beh@voorbeeld.nl', kind: 'local', role: 'beheerder', instanceId: 'main' };

test('beheerder maakt gebruikers en beheerders aan, geen andere rollen', async () => {
  const g = await h.createAccount({ user: beheerder, repo, body: { email: 'bg1@voorbeeld.nl', role: 'gebruiker' } });
  assert.equal(g.status, 201);
  assert.equal((await h.createAccount({ user: beheerder, repo, body: { email: 'bg2@voorbeeld.nl', role: 'beheerder' } })).status, 201);
  await assert.rejects(h.createAccount({ user: beheerder, repo, body: { email: 'bg3@voorbeeld.nl', role: 'admin' } }), { status: 400 });
  assert.equal(await repo.getAccount('bg3@voorbeeld.nl'), null);
  assert.equal((await repo.getMembership('main', 'bg1@voorbeeld.nl')).role, 'gebruiker');
  assert.equal((await repo.getAccount('bg1@voorbeeld.nl')).instanceId, 'main');
  await assert.rejects(h.createAccount({ user: beheerder, repo, body: { email: 'bg1@voorbeeld.nl' } }), { status: 409 });   // al lid
});

test('een beheerder beheert zijn eigen lidmaatschap niet', async () => {
  await h.createAccount({ user: admin, repo, body: { email: beheerder.email, role: 'beheerder' } });
  const p = { email: beheerder.email };
  await assert.rejects(h.setAccountRole({ user: beheerder, repo, params: p, body: { role: 'gebruiker' } }), { status: 403 });
  await assert.rejects(h.deleteAccount({ user: beheerder, repo, params: p }), { status: 403 });
  await assert.rejects(h.resetAccount({ user: beheerder, repo, params: p }), { status: 403 });
  assert.equal((await repo.getMembership('main', beheerder.email)).role, 'beheerder');
  // een andere beheerder beheren mag wel
  await h.createAccount({ user: beheerder, repo, body: { email: 'bg4@voorbeeld.nl', role: 'beheerder' } });
  assert.equal((await h.setAccountRole({ user: beheerder, repo, params: { email: 'bg4@voorbeeld.nl' }, body: { role: 'gebruiker' } })).status, 200);
  assert.equal((await h.resetAccount({ user: beheerder, repo, params: { email: 'bg4@voorbeeld.nl' } })).status, 200);
});

test('de lijst toont alleen de leden van de eigen organisatie, met wat beheerbaar is', async () => {
  await repo.saveOrganisation({ id: 'andere', name: 'Andere organisatie', createdAt: '2026-01-01' });
  await repo.saveAccount({ email: 'vreemd@voorbeeld.nl', role: 'gebruiker', instanceId: 'andere', passwordHash: 'x', createdAt: '2026-01-01' });
  await repo.saveMembership({ orgId: 'andere', email: 'vreemd@voorbeeld.nl', role: 'gebruiker' });
  const list = (await h.listAccounts({ user: beheerder, repo })).jsonBody;
  assert.ok(!list.some((a) => a.email === 'vreemd@voorbeeld.nl'));
  assert.equal(list.find((a) => a.email === beheerder.email).manageable, false);
  assert.equal(list.find((a) => a.email === 'bg1@voorbeeld.nl').manageable, true);
  assert.ok(list.every((a) => !('passwordHash' in a)));
  // een account van een andere organisatie is in deze organisatie niet te beheren
  for (const fn of [h.resetAccount, h.deleteAccount, h.setAccountRole]) {
    await assert.rejects(fn({ user: beheerder, repo, params: { email: 'vreemd@voorbeeld.nl' }, body: { role: 'beheerder' } }), { status: 404 });
  }
  assert.ok(await repo.getAccount('vreemd@voorbeeld.nl'));
});

test('iemand die al een account heeft wordt alleen lid: geen tijdelijk wachtwoord, eigen wachtwoord blijft', async () => {
  await repo.saveAccount({ email: 'elders@voorbeeld.nl', role: 'gebruiker', instanceId: 'andere', passwordHash: await P.hashPassword(PW), createdAt: '2026-01-01' });
  await repo.saveMembership({ orgId: 'andere', email: 'elders@voorbeeld.nl', role: 'gebruiker' });
  const add = (await h.createAccount({ user: beheerder, repo, body: { email: 'elders@voorbeeld.nl', role: 'gebruiker' } })).jsonBody;
  assert.equal(add.existing, true);
  assert.equal(add.tempPassword, null);
  assert.equal((await h.login({ repo, env: tenv, body: { email: 'elders@voorbeeld.nl', password: PW } })).status, 200);   // eigen wachtwoord werkt nog
  assert.deepEqual((await repo.listMembershipsOf('elders@voorbeeld.nl')).map((m) => m.orgId).sort(), ['andere', 'main']);
});

test('een wachtwoord resetten kan alleen als het account nergens anders lid is', async () => {
  // elders@ is lid van main en andere: de beheerder van main mag niet resetten (anders neemt hij het account over)
  await assert.rejects(h.resetAccount({ user: beheerder, repo, params: { email: 'elders@voorbeeld.nl' } }), { status: 403, message: /ook bij een andere organisatie/ });
  assert.equal((await h.login({ repo, env: tenv, body: { email: 'elders@voorbeeld.nl', password: PW } })).status, 200);   // ongewijzigd
});

test('verwijderen haalt het lidmaatschap weg; het account pas als er geen lidmaatschap meer is', async () => {
  assert.equal((await h.deleteAccount({ user: beheerder, repo, params: { email: 'elders@voorbeeld.nl' } })).status, 204);
  assert.equal(await repo.getMembership('main', 'elders@voorbeeld.nl'), null);
  assert.ok(await repo.getAccount('elders@voorbeeld.nl'));   // nog lid van andere
  const sess = await authorizeSession(hdr(cookieOf(await h.login({ repo, env: tenv, body: { email: 'elders@voorbeeld.nl', password: PW } }))), 'GET', repo, new Date(), env);
  assert.equal(sess.instanceId, 'andere');   // hij komt nu alleen nog in zijn andere organisatie
  assert.equal((await h.deleteAccount({ user: beheerder, repo, params: { email: 'bg1@voorbeeld.nl' } })).status, 204);
  assert.equal(await repo.getAccount('bg1@voorbeeld.nl'), null);   // geen lidmaatschap meer: account weg
});


// --- Gastouder ziek melden ---
test('ziek melden: toevoegen, dubbel is niets, gesorteerd, weer weghalen', async () => {
  await repo.setSickDays([]);
  await repo.setStartDate(null);
  assert.deepEqual((await call(h.putSickDay, { body: { date: '2026-03-12' } })).jsonBody.sickDays, ['2026-03-12']);
  assert.deepEqual((await call(h.putSickDay, { body: { date: '2026-03-05', sick: true } })).jsonBody.sickDays, ['2026-03-05', '2026-03-12']);
  assert.deepEqual((await call(h.putSickDay, { body: { date: '2026-03-05' } })).jsonBody.sickDays, ['2026-03-05', '2026-03-12']);   // al ziek gemeld
  assert.deepEqual(await repo.getSickDays(), ['2026-03-05', '2026-03-12']);
  assert.deepEqual((await call(h.getSettings)).jsonBody.sickDays, ['2026-03-05', '2026-03-12']);
  assert.deepEqual((await call(h.putSickDay, { body: { date: '2026-03-05', sick: false } })).jsonBody.sickDays, ['2026-03-12']);
  assert.deepEqual((await call(h.putSickDay, { body: { date: '2026-03-31', sick: false } })).jsonBody.sickDays, ['2026-03-12']);   // was niet ziek: niets te doen
  await call(h.putSickDay, { body: { date: '2026-03-12', sick: false } });
  assert.deepEqual(await repo.getSickDays(), []);
});

test('ziek melden: validatie, begindatum en maximum', async () => {
  for (const body of [undefined, {}, { date: '' }, { date: '12-03-2026' }, { date: '2026-02-30' }, { date: '2026-03-12', sick: 'ja' }]) {
    await assert.rejects(call(h.putSickDay, { body }), { status: 400 }, JSON.stringify(body));
  }
  await repo.setStartDate('2026-02-01');
  await assert.rejects(call(h.putSickDay, { body: { date: '2026-01-31' } }), { status: 400, message: /begindatum/ });
  assert.equal((await call(h.putSickDay, { body: { date: '2026-02-01' } })).status, 200);
  await call(h.putSickDay, { body: { date: '2026-02-01', sick: false } });
  assert.equal((await call(h.putSickDay, { body: { date: '2026-01-31', sick: false } })).status, 200);   // weghalen mag altijd
  await repo.setStartDate(null);
  await repo.setSickDays(Array.from({ length: 1000 }, (_, i) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10)));
  await assert.rejects(call(h.putSickDay, { body: { date: '2030-01-01' } }), { status: 400, message: /maximaal 1000/ });
  assert.equal((await call(h.putSickDay, { body: { date: '2020-01-01', sick: false } })).jsonBody.sickDays.length, 999);
  await repo.setSickDays([]);
});

test('ziek melden mag elke gebruiker die uren invult; platformbeheer zonder lidmaatschap niet', async () => {
  const u = { email: 'rol@voorbeeld.nl', kind: 'local', role: 'gebruiker', instanceId: 'main' };
  assert.equal((await h.putSickDay({ user: u, repo, env, params: {}, query: {}, body: { date: '2026-04-01' } })).status, 200);
  assert.deepEqual((await h.getSettings({ user: u, repo, env })).jsonBody.sickDays, ['2026-04-01']);   // ook zichtbaar voor een gebruiker
  const platform = { email: 'p@voorbeeld.nl', kind: 'microsoft', platformAdmin: true, role: null, instanceId: null };
  await assert.rejects(h.putSickDay({ user: platform, repo, env, body: { date: '2026-04-02' } }), { status: 403 });
  await repo.setSickDays([]);
});

test('gastouderbureaus: platformbeheer maakt de lijst, de gastouder kiest, het contract verwijst', async () => {
  const admin = require('../src/admin-handlers');
  const plain = { email: 'mw@voorbeeld.nl', kind: 'local', role: 'beheerder', instanceId: 'main' };   // beheerder, maar geen platformbeheerder
  await assert.rejects(admin.createAgency({ user: plain, repo, env, params: {}, body: { name: 'X' } }), (e) => e.status === 403);
  const a = (await call(admin.createAgency, { body: { name: 'Bureau Zon' } })).jsonBody;
  const b = (await call(admin.createAgency, { body: { name: 'Bureau Maan' } })).jsonBody;
  await assert.rejects(call(admin.createAgency, { body: { name: 'bureau zon' } }), (e) => e.status === 409);   // dubbel
  await assert.rejects(call(admin.createAgency, { body: { name: '  ' } }), (e) => e.status === 400);
  assert.deepEqual((await call(h.getSettings)).jsonBody.agencies.map((x) => x.name), ['Bureau Maan', 'Bureau Zon']);
  // aansluiten: alleen bestaande bureaus
  await assert.rejects(call(h.putAgencyLinks, { body: { agencyIds: ['bestaatniet1'] } }), (e) => e.status === 400);
  await assert.rejects(call(h.putAgencyLinks, { body: { agencyIds: 'zon' } }), (e) => e.status === 400);
  assert.deepEqual((await call(h.putAgencyLinks, { body: { agencyIds: [a.id, a.id] } })).jsonBody.agencyIds, [a.id]);
  // een contract mag alleen verwijzen naar een bureau waarbij je bent aangesloten
  await assert.rejects(call(h.createChild, { body: { firstName: 'Bureaukind', contracts: [K({ agencyId: b.id })] } }), (e) => e.status === 400);
  const kid = (await call(h.createChild, { body: { firstName: 'Bureaukind', contracts: [K({ agencyId: a.id }), K({})] } })).jsonBody;
  assert.equal(kid.contracts[0].agencyId, a.id);
  assert.equal(kid.contracts[1].agencyId, null);
  // niet-actief: niet meer te kiezen, maar de bestaande verwijzing blijft geldig
  await call(admin.updateAgency, { params: { id: a.id }, body: { active: false } });
  assert.equal((await call(h.putAgencyLinks, { body: { agencyIds: [a.id] } })).status, 200);   // blijven staan mag
  await assert.rejects(call(h.putAgencyLinks, { body: { agencyIds: [a.id, b.id, 'nietactief1'] } }), (e) => e.status === 400);
  assert.equal((await call(h.updateChild, { params: { id: kid.id }, body: { firstName: 'Bureaukind', contracts: kid.contracts } })).jsonBody.contracts[0].agencyId, a.id);
  // hernoemen en weer activeren
  const renamed = (await call(admin.updateAgency, { params: { id: a.id }, body: { name: 'Bureau Zonnig', active: true } })).jsonBody;
  assert.deepEqual([renamed.name, renamed.active], ['Bureau Zonnig', true]);
  await assert.rejects(call(admin.updateAgency, { params: { id: a.id }, body: { name: 'Bureau Maan' } }), (e) => e.status === 409);
  await assert.rejects(call(admin.updateAgency, { params: { id: 'bestaatniet1' }, body: { active: false } }), (e) => e.status === 404);
  // urensysteem per bureau: standaard geen, alleen platformbeheer, alleen bekende waarden
  assert.equal(renamed.hoursSystem, '');
  assert.equal((await call(admin.updateAgency, { params: { id: a.id }, body: { hoursSystem: 'portabase' } })).jsonBody.hoursSystem, 'portabase');
  await assert.rejects(call(admin.updateAgency, { params: { id: a.id }, body: { hoursSystem: 'excel' } }), (e) => e.status === 400);
  await assert.rejects(admin.updateAgency({ user: plain, repo, env, params: { id: a.id }, body: { hoursSystem: '' } }), (e) => e.status === 403);
  assert.equal((await call(h.getSettings)).jsonBody.agencies.find((x) => x.id === a.id).hoursSystem, 'portabase');
  assert.equal((await call(admin.updateAgency, { params: { id: a.id }, body: { hoursSystem: null } })).jsonBody.hoursSystem, '');
  assert.equal((await call(admin.createAgency, { body: { name: 'Bureau Ster', hoursSystem: 'portabase' } })).jsonBody.hoursSystem, 'portabase');
  // URL van het urensysteem: alleen https, zonder inloggegevens; leeg wist hem
  assert.equal(renamed.hoursUrl, '');
  assert.equal((await call(admin.updateAgency, { params: { id: a.id }, body: { hoursUrl: ' https://zon.portabase.nl ' } })).jsonBody.hoursUrl, 'https://zon.portabase.nl/');
  for (const bad of ['http://zon.portabase.nl', 'javascript:alert(1)', 'https://user:pw@zon.portabase.nl', 'zon.portabase.nl', 'https://localhost', 42, 'https://x.nl/' + 'a'.repeat(300)])
    await assert.rejects(call(admin.updateAgency, { params: { id: a.id }, body: { hoursUrl: bad } }), (e) => e.status === 400);
  assert.equal((await call(h.getSettings)).jsonBody.agencies.find((x) => x.id === a.id).hoursUrl, 'https://zon.portabase.nl/');
  assert.equal((await call(admin.updateAgency, { params: { id: a.id }, body: { hoursUrl: '' } })).jsonBody.hoursUrl, '');
  assert.equal((await call(admin.createAgency, { body: { name: 'Bureau Komeet', hoursSystem: 'portabase', hoursUrl: 'https://komeet.portabase.nl/login' } })).jsonBody.hoursUrl, 'https://komeet.portabase.nl/login');
});

test('import van de Excel-planning: alleen platformbeheer, voorbeeld zonder opslaan, daarna toevoegen en niet dubbel', async () => {
  const admin = require('../src/admin-handlers');
  const { xlsx, serial, time } = require('./xlsx-helper');
  const kinderen = { B2: 'Kinderen', C2: 'Geboortedatum', F2: 'Achternaam', G2: 'Contract nummer', H2: 'Vaste tijden',
    B3: 'Vrij', B4: 'Imp', C4: serial('2022-03-22'), F4: 'Eerste', G4: '2024.00160', H4: '08:30-17:00', B5: 'Tweede', F5: 'Kind', B6: 'Zonder', C6: 7, D6: { f: 'IF(1,2)', v: 3 } };
  const planning = {
    2025: { A1: serial('2025-01-01'),
      B4: serial('2025-01-06'), E4: serial('2025-01-07'), B5: 'Imp', C5: time('08:30'), D5: time('17:00'), B6: 'Tweede', C6: time('09:00'), D6: time('12:15'),
      B7: 'Onbekend', C7: time('09:00'), D7: time('10:00'), B8: 'Week', C8: 3, B9: 'Tweede', E5: 'Vrij', E6: 'Imp', F6: time('10:00'), G6: time('09:00'),
      B12: serial('2025-01-13'), B13: 'Imp', C13: time('10:00'), D13: time('11:00'), E12: serial('2024-12-31'), E13: 'Imp', F13: time('08:00'), G13: time('09:00') },
    2026: { A1: serial('2026-01-01'), B4: serial('2026-02-02'), B5: 'Imp', C5: time('08:00'), D5: time('12:00'), B6: 'Tweede', C6: time('08:00'), D6: time('09:30') },
  };
  const file = xlsx({ Kinderen: kinderen, ...planning, '2025 uren': { A1: 'x' }, 'Over de jaren': { A1: 'x' } });
  const user = fixedUser, plain = { ...fixedUser, platformAdmin: false };
  const b64 = file.toString('base64');
  await assert.rejects(admin.importPlanning({ user: plain, repo, env, params: {}, body: { file: b64 } }), (e) => e.status === 403);
  await assert.rejects(call(admin.importPlanning, { body: { file: Buffer.from('geen zip').toString('base64') } }), (e) => e.status === 400);
  await assert.rejects(call(admin.importPlanning, { body: {} }), (e) => e.status === 400);
  await assert.rejects(call(admin.importPlanning, { body: { file: b64, years: [2031] } }), (e) => e.status === 400);

  const before = (await repo.listChildren()).length;
  // zonder keuze: beide jaren in het voorbeeld, de lijst met beschikbare jaren erbij (alleen bladen met alleen een jaartal)
  const all = (await call(admin.importPlanning, { body: { file: b64 } })).jsonBody;
  assert.deepEqual(all.availableYears, [2025, 2026]);
  // alleen 2025 kiezen
  const preview = (await call(admin.importPlanning, { body: { file: b64, years: [2025] } })).jsonBody;
  assert.equal(preview.applied, false);
  assert.deepEqual(preview.selectedYears, [2025]);
  assert.deepEqual(preview.children.map((c) => [c.name, c.child, c.years.map((y) => [y.year, y.contract, y.entries])]), [['Imp Eerste', 'nieuw', [[2025, 'nieuw', 2]]], ['Tweede Kind', 'nieuw', [[2025, 'nieuw', 1]]], ['Zonder', 'nieuw', []]]);
  assert.equal(preview.entries.minutes, 8.5 * 60 + 3.25 * 60 + 60);   // 08:30–17:00, 09:00–12:15 en 10:00–11:00
  assert.equal(preview.entries.outside, 1);                       // 31-12-2024 valt buiten het jaar
  assert.ok(preview.warnings.some((w) => /Onbekend/.test(w)) && preview.warnings.some((w) => /eindtijd/.test(w)));
  // datum voluit in de meldingen, zodat dag en maand niet te verwarren zijn
  assert.ok(preview.warnings.includes('Blad "2025", maandag 6 januari 2025: "Tweede" heeft geen geldige begin- en eindtijd; overgeslagen.'), preview.warnings.join('\n'));
  assert.ok(preview.warnings.includes('Blad "2025", dinsdag 7 januari 2025: Imp 10:00–09:00: de eindtijd ligt niet na de begintijd; overgeslagen.'));
  assert.equal((await repo.listChildren()).length, before);       // voorbeeld slaat niets op

  const done = (await call(admin.importPlanning, { body: { file: b64, years: [2025], apply: true } })).jsonBody;
  assert.equal(done.applied, true);
  const kids = await repo.listChildren(), imp = kids.find((c) => c.name === 'Imp Eerste');
  assert.equal(kids.length, before + 3);
  assert.equal(imp.birthDate, '2022-03-22');
  assert.equal(imp.contracts.length, 1);   // alleen 2025: er is geen contract voor 2026 gemaakt
  assert.deepEqual([imp.contracts[0].start, imp.contracts[0].end, imp.contracts[0].number, imp.contracts[0].rate, imp.contracts[0].schedule], ['2025-01-01', '2025-12-31', '2024.00160', null, null]);
  assert.equal(kids.find((c) => c.name === 'Zonder').birthDate, null);   // een getal is geen geboortedatum
  assert.equal(kids.find((c) => c.name === 'Zonder').contracts.length, 0);   // geen uren in de gekozen jaren: kind zonder contract
  const entries = (await repo.listAllEntries()).filter((e) => e.contractId === imp.contracts[0].id).map((e) => `${e.date} ${e.start}-${e.end}`).sort();
  assert.deepEqual(entries, ['2025-01-06 08:30-17:00', '2025-01-13 10:00-11:00']);

  // nog een keer: niets erbij
  const again = (await call(admin.importPlanning, { body: { file: b64, years: [2025], apply: true } })).jsonBody;
  assert.deepEqual(again.children.map((c) => [c.child, c.years.map((y) => [y.contract, y.entries, y.duplicates])]), [['bestaat al', [['bestaand', 0, 2]]], ['bestaat al', [['bestaand', 0, 1]]], ['bestaat al', []]]);
  assert.equal((await repo.listChildren()).length, before + 3);
  assert.equal((await repo.listAllEntries()).filter((e) => e.contractId === imp.contracts[0].id).length, 2);

  // daarna ook 2026 (beide jaren gekozen): bestaande kinderen krijgen er een tweede contract bij, 2025 verandert niet
  const both = (await call(admin.importPlanning, { body: { file: b64, years: [2025, 2026], apply: true } })).jsonBody;
  assert.equal(both.entries.add, 2);
  assert.equal(both.entries.duplicate, 3);
  const imp2 = (await repo.listChildren()).find((c) => c.name === 'Imp Eerste');
  assert.deepEqual(imp2.contracts.map((c) => [c.start, c.end]), [['2025-01-01', '2025-12-31'], ['2026-01-01', '2026-12-31']]);
  assert.equal(imp2.contracts[0].id, imp.contracts[0].id);
  assert.equal((await repo.listAllEntries()).filter((e) => e.contractId === imp2.contracts[1].id).length, 1);
});

test('instellingen bevatten de datum van de eerste registratie', async () => {
  const all = await repo.listAllEntries();
  const first = all.map((e) => e.date).sort()[0] || null;
  assert.equal((await call(h.getSettings)).jsonBody.firstEntry, first);
  assert.ok(first, 'er zijn registraties in deze testreeks');
});

test('foto van een kind: klein JPEG, optioneel, blijft staan als je niets meestuurt', async () => {
  const jpeg = 'data:image/jpeg;base64,' + Buffer.from('kleine foto').toString('base64');
  await assert.rejects(call(h.createChild, { body: { firstName: 'Foto', photo: 'data:text/html;base64,PHNjcmlwdD4=' } }), (e) => e.status === 400);
  await assert.rejects(call(h.createChild, { body: { firstName: 'Foto', photo: 'https://voorbeeld.nl/x.jpg' } }), (e) => e.status === 400);
  await assert.rejects(call(h.createChild, { body: { firstName: 'Foto', photo: 'data:image/jpeg;base64,' + 'A'.repeat(30000) } }), (e) => e.status === 400);
  const kid = (await call(h.createChild, { body: { firstName: 'Foto', photo: jpeg, contracts: [K({})] } })).jsonBody;
  assert.equal(kid.photo, jpeg);
  assert.equal((await call(h.listChildren)).jsonBody.find((c) => c.id === kid.id).photo, jpeg);
  // zonder photo in het verzoek blijft de foto; met null gaat hij weg
  assert.equal((await call(h.updateChild, { params: { id: kid.id }, body: { firstName: 'Foto', contracts: kid.contracts } })).jsonBody.photo, jpeg);
  assert.equal((await call(h.updateChild, { params: { id: kid.id }, body: { firstName: 'Foto', contracts: kid.contracts, photo: null } })).jsonBody.photo, null);
  assert.equal((await call(h.createChild, { body: { firstName: 'Zonderfoto' } })).jsonBody.photo, null);
});

test('import in een jaar dat al deels met de hand is ingevuld: geen dubbele uren, geen extra contract waar een bestaand past', async () => {
  const admin = require('../src/admin-handlers');
  const { xlsx, serial, time } = require('./xlsx-helper');
  // het kind staat er al, met een eigen contract (niet het hele kalenderjaar) en een paar handmatige uren
  const kid = (await call(h.createChild, { body: { firstName: 'Handje', lastName: 'Eerder', contracts: [K({ start: '2027-03-01', end: '2028-02-29' })] } })).jsonBody;
  const cid = kid.contracts[0].id;
  const put = (date, start, end) => call(h.createEntry, { body: { contractId: cid, date, start, end } });
  await put('2027-03-01', '08:00', '12:00');   // zelfde tijden als Excel
  await put('2027-03-02', '09:00', '10:00');   // andere tijden dan Excel
  const file = xlsx({
    Kinderen: { B2: 'Kinderen', F2: 'Achternaam', B4: 'Handje', F4: 'Eerder' },
    2027: { A1: serial('2027-01-01'),
      B4: serial('2027-03-01'), B5: 'Handje', C5: time('08:00'), D5: time('12:00'),          // al aanwezig (zelfde)
      E4: serial('2027-03-02'), E5: 'Handje', F5: time('08:00'), G5: time('12:00'),          // al aanwezig, andere tijden
      H4: serial('2027-03-04'), H5: 'Handje', I5: time('13:00'), J5: time('17:00'),          // nieuw, binnen het bestaande contract
      K4: serial('2027-02-05'), K5: 'Handje', L5: time('08:00'), M5: time('09:00') },        // vóór het contract: nieuw contract voor 2027
  });
  const b64 = file.toString('base64');
  const preview = (await call(admin.importPlanning, { body: { file: b64 } })).jsonBody;
  assert.deepEqual(preview.children.map((c) => [c.name, c.child, c.years.map((y) => [y.contract, y.entries, y.duplicates, y.conflicts])]), [['Handje Eerder', 'bestaat al', [['bestaand + nieuw', 2, 1, 1]]]]);
  assert.ok(preview.warnings.some((w) => /overgeslagen omdat er in de app al uren/.test(w) && /09:00–10:00/.test(w)));
  const before = (await repo.listAllEntries()).length;
  await call(admin.importPlanning, { body: { file: b64, apply: true } });
  const child = (await repo.listChildren()).find((c) => c.id === kid.id);
  assert.equal(child.contracts.length, 2);
  const fresh = child.contracts.find((c) => c.id !== cid);
  assert.deepEqual([fresh.start, fresh.end], ['2027-01-01', '2027-12-31']);
  const mine = (await repo.listAllEntries()).filter((e) => e.contractId === cid || e.contractId === fresh.id).map((e) => `${e.date} ${e.start}-${e.end} ${e.contractId === cid ? 'oud' : 'nieuw'}`).sort();
  assert.deepEqual(mine, ['2027-02-05 08:00-09:00 nieuw', '2027-03-01 08:00-12:00 oud', '2027-03-02 09:00-10:00 oud', '2027-03-04 13:00-17:00 oud']);
  assert.equal((await repo.listAllEntries()).length, before + 2);
  // en nog een keer: alles is nu al aanwezig
  const again = (await call(admin.importPlanning, { body: { file: b64, apply: true } })).jsonBody;
  assert.equal(again.entries.add, 0);
  assert.equal((await repo.listAllEntries()).length, before + 2);
});

test('import t/m een datum: latere uren (planning) blijven buiten het voorbeeld en de import', async () => {
  const admin = require('../src/admin-handlers');
  const { xlsx, serial, time } = require('./xlsx-helper');
  const file = xlsx({
    Kinderen: { B2: 'Kinderen', F2: 'Achternaam', B4: 'Tot', F4: 'Vandaag' },
    2029: { A1: serial('2029-01-01'), B4: serial('2029-03-05'), B5: 'Tot', C5: time('08:00'), D5: time('12:00'), E4: serial('2029-03-06'), E5: 'Tot', F5: time('08:00'), G5: time('12:00'),
      H4: serial('2029-03-07'), H5: 'Tot', I5: time('08:00'), J5: time('12:00') },
  });
  const b64 = file.toString('base64');
  await assert.rejects(call(admin.importPlanning, { body: { file: b64, until: 'vandaag' } }), (e) => e.status === 400);
  const preview = (await call(admin.importPlanning, { body: { file: b64, until: '2029-03-06' } })).jsonBody;
  assert.deepEqual([preview.entries.add, preview.entries.later], [2, 1]);
  assert.ok(preview.warnings.some((w) => /1 uren na dinsdag 6 maart 2029 /.test(w)));
  await call(admin.importPlanning, { body: { file: b64, until: '2029-03-06', apply: true } });
  const kid = (await repo.listChildren()).find((c) => c.name === 'Tot Vandaag');
  assert.deepEqual((await repo.listAllEntries()).filter((e) => e.contractId === kid.contracts[0].id).map((e) => e.date).sort(), ['2029-03-05', '2029-03-06']);
  // zonder grens komt de rest er later bij
  assert.equal((await call(admin.importPlanning, { body: { file: b64, apply: true } })).jsonBody.entries.add, 1);
});

test('aansluiting bij gastouderbureaus met periodes en de waarschuwing bij meer dan twee tegelijk', async () => {
  const admin = require('../src/admin-handlers');
  const { overLimit } = require('../src/agency-links');
  const mk = async (name) => (await call(admin.createAgency, { body: { name } })).jsonBody.id;
  const [a, b, c, d] = [await mk('Periode A'), await mk('Periode B'), await mk('Periode C'), await mk('Periode D')];
  const put = (links) => call(h.putAgencyLinks, { body: { links } });
  // ongeldige invoer
  await assert.rejects(put([{ agencyId: a, from: '2027-02-30' }]), (e) => e.status === 400);
  await assert.rejects(put([{ agencyId: a, from: '2027-05-01', to: '2027-04-01' }]), (e) => e.status === 400);
  await assert.rejects(put([{ agencyId: 'bestaatniet1' }]), (e) => e.status === 400);
  await assert.rejects(put('a'), (e) => e.status === 400);
  // twee bureaus tegelijk is goed, geen waarschuwing
  let r = (await put([{ agencyId: a, from: '2027-01-01', to: null }, { agencyId: b, from: '2027-01-01', to: '2027-12-31' }])).jsonBody;
  assert.deepEqual(r.agencyWarnings, []);
  assert.deepEqual(r.agencyIds.sort(), [a, b].sort());
  // een derde die overlapt: waarschuwing voor precies de overlap (ook als B afloopt en D erbij komt, zolang het er drie zijn)
  r = (await put([{ agencyId: a, from: '2027-01-01', to: null }, { agencyId: b, from: '2027-01-01', to: '2027-12-31' }, { agencyId: c, from: '2027-10-01', to: '2028-03-31' }, { agencyId: d, from: '2028-01-01', to: null }])).jsonBody;
  assert.deepEqual(r.agencyWarnings, [{ from: '2027-10-01', to: '2028-03-31', count: 3, type: 'gastouder' }]);   // A, B en C; daarna A, C en D: aaneengesloten, steeds drie
  assert.equal(r.agencyLimit.max, 2);
  assert.deepEqual((await call(h.getSettings)).jsonBody.agencyWarnings, r.agencyWarnings);
  assert.equal((await call(h.getSettings)).jsonBody.agencyLinks.length, 4);
  // dezelfde twee keer (opnieuw aangesloten) telt als één bureau
  assert.deepEqual(overLimit([{ agencyId: a, from: '2027-01-01', to: '2027-06-30' }, { agencyId: a, from: '2027-03-01', to: null }, { agencyId: b, from: null, to: null }]), []);
  // vóór de ingangsdatum van de regel (1 juli 2026) is er geen overtreding, ook niet bij drie bureaus
  assert.deepEqual(overLimit([{ agencyId: a, from: '2025-01-01', to: '2026-06-30' }, { agencyId: b, from: '2025-01-01', to: '2026-06-30' }, { agencyId: c, from: '2025-01-01', to: '2026-06-30' }]), []);
  assert.deepEqual(overLimit([{ agencyId: a, from: null, to: null }, { agencyId: b, from: null, to: null }, { agencyId: c, from: null, to: null }]), [{ from: '2026-07-01', to: null, count: 3 }]);
  // oude gegevens (alleen een lijst bureaus) blijven werken: aansluiting zonder periode
  await repo.setAgencyIds([a]);
  await repo.setAgencyLinks(null);
  assert.deepEqual((await call(h.getSettings)).jsonBody.agencyLinks, [{ agencyId: a, from: null, to: null }]);
  // een contract mag nog steeds alleen verwijzen naar een bureau waarbij je (ooit) bent aangesloten
  await assert.rejects(call(h.createChild, { body: { firstName: 'Bureaukind2', contracts: [K({ agencyId: d })] } }), (e) => e.status === 400);
});

test('soorten opvang: bureaus doen gastouder en/of bso, de gastouder kiest, contracten en tarieven volgen', async () => {
  const admin = require('../src/admin-handlers');
  const mk = async (name, types) => (await call(admin.createAgency, { body: { name, types } })).jsonBody;
  const go = await mk('Soort Alleen GO', ['gastouder']), bso = await mk('Soort Alleen BSO', ['bso']), both = await mk('Soort Beide', ['gastouder', 'bso']);
  assert.deepEqual([go.types, bso.types, both.types], [['gastouder'], ['bso'], ['gastouder', 'bso']]);
  assert.deepEqual((await call(admin.createAgency, { body: { name: 'Soort Zonder' } })).jsonBody.types, ['gastouder']);   // standaard gastouder
  await assert.rejects(call(admin.createAgency, { body: { name: 'Soort Fout', types: [] } }), (e) => e.status === 400);
  await assert.rejects(call(admin.createAgency, { body: { name: 'Soort Fout2', types: ['opa'] } }), (e) => e.status === 400);
  const links = (l) => call(h.putAgencyLinks, { body: { links: l } });
  const cur = async () => (await call(h.getSettings)).jsonBody;
  const k = (extra) => K({ start: '2030-01-01', end: '2030-12-31', ...extra });
  // alleen een gastouder-bureau: bso niet beschikbaar
  await links([{ agencyId: go.id }]);
  let st = await cur();
  assert.deepEqual([st.availableTypes, st.enabledTypes], [['gastouder'], ['gastouder']]);
  await assert.rejects(call(h.createChild, { body: { firstName: 'SoortKind', contracts: [k({ type: 'bso' })] } }), (e) => e.status === 400 && /bso/.test(e.message));
  await assert.rejects(call(h.putCareTypes, { body: { careTypes: ['bso'] } }), (e) => e.status === 400);
  await assert.rejects(call(h.putRates, { body: { rates: [{ from: '2030-01-01', rate: 5, type: 'bso' }] } }), (e) => e.status === 400);
  // een bureau dat beide doet: bso beschikbaar, standaard zijn beide actief; per soort een eigen algemeen tarief
  await links([{ agencyId: go.id }, { agencyId: both.id }]);
  st = await cur();
  assert.deepEqual([st.availableTypes, st.enabledTypes, st.careTypes], [['gastouder', 'bso'], ['gastouder', 'bso'], null]);
  const rates = (await call(h.putRates, { body: { rates: [{ from: '2030-01-01', rate: 7, type: 'gastouder' }, { from: '2030-01-01', rate: 5.5, type: 'bso' }] } })).jsonBody.rates;
  assert.deepEqual(rates.map((r) => [r.type, r.rate]), [['gastouder', 7], ['bso', 5.5]]);   // dezelfde periode mag voor een andere soort
  await assert.rejects(call(h.putRates, { body: { rates: [{ from: '2030-01-01', rate: 7 }, { from: '2030-06-01', rate: 8, type: 'gastouder' }] } }), (e) => e.status === 400);   // overlap binnen één soort
  // het contract: soort en bureau moeten bij elkaar passen
  await assert.rejects(call(h.createChild, { body: { firstName: 'SoortKind', contracts: [k({ type: 'bso', agencyId: go.id })] } }), (e) => e.status === 400 && /doet geen bso/.test(e.message));
  const kid = (await call(h.createChild, { body: { firstName: 'SoortKind', contracts: [k({ type: 'gastouder', agencyId: go.id }), k({ start: '2031-01-01', end: '2031-12-31', type: 'bso', agencyId: both.id }), k({ start: '2032-01-01', end: '2032-12-31' })] } })).jsonBody;
  assert.deepEqual(kid.contracts.map((c) => c.type), ['gastouder', 'bso', 'gastouder']);   // zonder soort: gastouder
  // de gastouder zet bso uit: bestaande contracten blijven, nieuwe niet
  await call(h.putCareTypes, { body: { careTypes: ['gastouder'] } });
  assert.deepEqual((await cur()).enabledTypes, ['gastouder']);
  assert.equal((await call(h.updateChild, { params: { id: kid.id }, body: { firstName: 'SoortKind', contracts: kid.contracts } })).status, 200);
  await assert.rejects(call(h.updateChild, { params: { id: kid.id }, body: { firstName: 'SoortKind', contracts: [...kid.contracts, k({ start: '2033-01-01', end: '2033-12-31', type: 'bso' })] } }), (e) => e.status === 400);
  await assert.rejects(call(h.putCareTypes, { body: { careTypes: [] } }), (e) => e.status === 400);
  await call(h.putCareTypes, { body: { careTypes: ['gastouder', 'bso'] } });
  // tarieven per bureau: alleen voor aangesloten bureaus en soorten die ze doen
  const put = (l) => call(h.putAgencyRates, { body: { agencyRates: l } });
  await assert.rejects(put([{ agencyId: bso.id, type: 'bso', from: '2030-01-01', rate: 6 }]), (e) => e.status === 400);   // niet aangesloten
  await assert.rejects(put([{ agencyId: go.id, type: 'bso', from: '2030-01-01', rate: 6 }]), (e) => e.status === 400);    // bureau doet geen bso
  await assert.rejects(put([{ agencyId: both.id, type: 'bso', from: '2030-01-01', rate: 6 }, { agencyId: both.id, type: 'bso', from: '2030-03-01', rate: 7 }]), (e) => e.status === 400);   // overlap
  const ar = (await put([{ agencyId: both.id, type: 'bso', from: '2030-01-01', to: '2030-12-31', rate: 6 }, { agencyId: both.id, type: 'gastouder', from: '2030-01-01', rate: 7.25 }, { agencyId: both.id, type: 'bso', from: '2031-01-01', rate: 6.5 }])).jsonBody.agencyRates;
  assert.equal(ar.length, 3);
  assert.deepEqual((await cur()).agencyRates.map((r) => r.rate).sort(), [6, 6.5, 7.25]);
  // het maximum van twee bureaus telt per soort: GO + GO(beide) + ... drie bureaus voor gastouder, maar bso maar twee
  await links([{ agencyId: go.id }, { agencyId: both.id }, { agencyId: bso.id }, { agencyId: (await mk('Soort Nog Een GO', ['gastouder'])).id }]);
  const w = (await cur()).agencyWarnings.filter((x) => x.from >= '2026-07-01');
  assert.deepEqual(w.map((x) => [x.type, x.count]), [['gastouder', 3]]);   // gastouder: go + both + nog een = 3; bso: both + bso = 2
  // oude bureaus zonder soort doen gastouder (we zetten het veld hier niet, dus de standaard geldt)
  assert.deepEqual((await call(h.getSettings)).jsonBody.agencies.find((a) => a.id === go.id).types, ['gastouder']);
});

test('onboarding: een nieuwe organisatie kan pas kinderen toevoegen als er een gastouderbureau is gekozen', async () => {
  const admin = require('../src/admin-handlers');
  const created = (await call(admin.createOrganisation, { body: { name: 'Nieuwe Onboarding' } })).jsonBody.organisation;
  const orgRepo = repo.forInstance(created.id);
  const mgr = { email: 'mgr@onboarding.nl', kind: 'local', role: 'beheerder', instanceId: created.id };
  const run = (fn, extra = {}) => fn({ user: mgr, repo: orgRepo, env, params: {}, query: {}, ...extra });
  assert.equal((await run(h.getSettings)).jsonBody.agencyRequired, true);
  await assert.rejects(run(h.createChild, { body: { firstName: 'Te vroeg' } }), (e) => e.status === 400 && /gastouderbureau/.test(e.message));
  const ag = (await call(admin.createAgency, { body: { name: 'Onboarding Bureau' } })).jsonBody;
  await run(h.putAgencyLinks, { body: { links: [{ agencyId: ag.id }] } });
  assert.equal((await run(h.getSettings)).jsonBody.agencyRequired, false);
  assert.equal((await run(h.createChild, { body: { firstName: 'Nu wel' } })).status, 201);
  // een bestaande organisatie (zonder vlag) is niet geblokkeerd
  assert.equal((await call(h.getSettings)).jsonBody.agencyRequired, false);
});

test('aansluiting: één bureau mag niet overlappen met zichzelf, aansluitende periodes en verschillende bureaus wel', async () => {
  const admin = require('../src/admin-handlers');
  const mk = async (name) => (await call(admin.createAgency, { body: { name } })).jsonBody.id;
  const [a, b] = [await mk('Zelfoverlap A'), await mk('Zelfoverlap B')];
  const put = (links) => call(h.putAgencyLinks, { body: { links } });
  // dezelfde periode in een andere die erin valt (zoals Bibaloe 2023-2026 en nov 2026): niet toegestaan
  await assert.rejects(put([{ agencyId: a, from: '2023-01-01', to: '2026-12-31' }, { agencyId: a, from: '2026-11-01', to: '2026-11-30' }]), (e) => e.status === 400 && /overlappende periodes/.test(e.message) && /Zelfoverlap A/.test(e.message));
  await assert.rejects(put([{ agencyId: a, from: '2026-01-01', to: null }, { agencyId: a, from: '2027-01-01', to: '2027-06-30' }]), (e) => e.status === 400);   // een open einde overlapt alles daarna
  await assert.rejects(put([{ agencyId: a }, { agencyId: a, from: '2026-01-01', to: '2026-02-01' }]), (e) => e.status === 400);                       // zonder datums overlapt alles
  await assert.rejects(put([{ agencyId: a, from: '2026-01-01', to: '2026-03-31' }, { agencyId: a, from: '2026-03-31', to: '2026-06-30' }]), (e) => e.status === 400);   // één dag overlap
  // een tweede periode zonder overlap mag wel, ook direct aansluitend (de dag erna) en in willekeurige volgorde
  const ok = (await put([{ agencyId: a, from: '2026-04-01', to: null }, { agencyId: a, from: '2023-01-01', to: '2026-03-31' }])).jsonBody;
  assert.equal(ok.agencyLinks.length, 2);
  // verschillende bureaus mogen elkaar wel overlappen (dat is de regel van maximaal twee tegelijk)
  assert.equal((await put([{ agencyId: a, from: '2026-01-01', to: null }, { agencyId: b, from: '2026-01-01', to: null }])).status, 200);
});

test('status van de uren per kind per maand: geen status, ingediend, betaald', async () => {
  const kid = (await call(h.createChild, { body: { firstName: 'Statuskind', contracts: [K({})] } })).jsonBody;
  const set = (extra, now) => call(h.putMonthStatus, { body: { childId: kid.id, month: '2026-03', status: 'ingediend', ...extra }, now });
  const cur = async () => (await call(h.getSettings)).jsonBody.monthStatus;
  assert.deepEqual(await cur(), {});   // standaard: geen status
  let r = (await set({}, new Date('2026-04-02T10:00:00Z'))).jsonBody.monthStatus;
  assert.deepEqual(r[`${kid.id}|2026-03`], { status: 'ingediend', by: 'mariko@voorbeeld.nl', byName: '', at: '2026-04-02T10:00:00.000Z' });
  r = (await set({ status: 'betaald' }, new Date('2026-04-20T10:00:00Z'))).jsonBody.monthStatus;
  assert.equal(r[`${kid.id}|2026-03`].status, 'betaald');
  assert.equal(Object.keys(await cur()).filter((k) => k.startsWith(kid.id)).length, 1);   // één status per kind en maand
  // een andere maand is los van de eerste
  await set({ month: '2026-04' });
  assert.equal(Object.keys(await cur()).filter((k) => k.startsWith(kid.id)).length, 2);
  // terug naar geen status haalt de regel weg
  await set({ status: 'geen' });
  assert.equal((await cur())[`${kid.id}|2026-03`], undefined);
  assert.ok((await cur())[`${kid.id}|2026-04`]);
  // ongeldige invoer
  await assert.rejects(set({ status: 'goedgekeurd' }), (e) => e.status === 400);
  await assert.rejects(set({ month: '2026-13' }), (e) => e.status === 400);
  await assert.rejects(set({ childId: 'x y' }), (e) => e.status === 400);
  await assert.rejects(set({ childId: 'bestaatniet1' }), (e) => e.status === 404);
  // een gebruiker (alleen uren invullen) mag het ook; zonder dat recht niet
  const gebruiker = { email: 'g@voorbeeld.nl', kind: 'local', role: 'gebruiker', instanceId: 'main' };
  assert.equal((await h.putMonthStatus({ user: gebruiker, repo, env, params: {}, body: { childId: kid.id, month: '2026-05', status: 'ingediend' } })).status, 200);
  await assert.rejects(h.putMonthStatus({ user: { ...gebruiker, role: 'onbekend' }, repo, env, params: {}, body: { childId: kid.id, month: '2026-05', status: 'betaald' } }), (e) => e.status === 403);
  // een andere administratie ziet de status niet
  assert.deepEqual(await repo.forInstance('andereorg').listMonthStatuses(), []);
});

test('0-registratie per kind per maand: alleen met een lopend contract en zonder uren, los van de status', async () => {
  const kid = (await call(h.createChild, { body: { firstName: 'Nulkind', contracts: [K({ start: '2026-02-01', end: '2026-06-30' })] } })).jsonBody;
  const set = (extra, now) => call(h.putZeroReg, { body: { childId: kid.id, month: '2026-03', zero: true, ...extra }, now });
  const cur = async () => (await call(h.getSettings)).jsonBody.zeroRegs;
  assert.equal((await cur())[`${kid.id}|2026-03`], undefined);   // standaard: geen
  const r = (await set({}, new Date('2026-04-01T09:00:00Z'))).jsonBody.zeroRegs;
  assert.deepEqual(r[`${kid.id}|2026-03`], { by: 'mariko@voorbeeld.nl', byName: '', at: '2026-04-01T09:00:00.000Z' });
  // de status staat er los van: zetten of weghalen raakt de 0-registratie niet
  await call(h.putMonthStatus, { body: { childId: kid.id, month: '2026-03', status: 'ingediend' } });
  await call(h.putMonthStatus, { body: { childId: kid.id, month: '2026-03', status: 'geen' } });
  assert.ok((await cur())[`${kid.id}|2026-03`]);
  // uitzetten haalt de regel weg; nog een keer uitzetten kan ook
  await set({ zero: false }); await set({ zero: false });
  assert.equal((await cur())[`${kid.id}|2026-03`], undefined);
  // geen lopend contract in die maand, of al uren geschreven: niet aan te zetten
  await assert.rejects(set({ month: '2026-08' }), (e) => e.status === 400 && /geen lopend contract/.test(e.message));
  await call(h.createEntry, { body: { date: '2026-04-07', contractId: kid.contracts[0].id, start: '08:00', end: '12:00' } });
  await assert.rejects(set({ month: '2026-04' }), (e) => e.status === 400 && /al uren/.test(e.message));
  // ongeldige invoer en rechten
  await assert.rejects(set({ zero: 'ja' }), (e) => e.status === 400);
  await assert.rejects(set({ month: '2026-3' }), (e) => e.status === 400);
  await assert.rejects(set({ childId: 'bestaatniet1' }), (e) => e.status === 404);
  const gebruiker = { email: 'g@voorbeeld.nl', kind: 'local', role: 'gebruiker', instanceId: 'main' };
  assert.equal((await h.putZeroReg({ user: gebruiker, repo, env, params: {}, body: { childId: kid.id, month: '2026-05', zero: true } })).status, 200);
  await assert.rejects(h.putZeroReg({ user: { ...gebruiker, role: 'onbekend' }, repo, env, params: {}, body: { childId: kid.id, month: '2026-05', zero: false } }), (e) => e.status === 403);
  assert.deepEqual(await repo.forInstance('andereorg').listZeroRegs(), []);   // een andere administratie ziet hem niet
  await set({ month: '2026-05', zero: false });
  await call(h.deleteChild, { params: { id: kid.id } });
});

test('voorkeuren per account: het thema, standaard automatisch, en een eigen naam', async () => {
  const u = (email) => ({ email, kind: 'local', role: 'gebruiker', instanceId: 'main', name: 'x', mustChange: false });
  const me = async (email) => (await h.me({ user: u(email), repo })).jsonBody.prefs;
  assert.deepEqual(await me('thema@voorbeeld.nl'), { theme: 'auto', name: '' });   // standaard
  await assert.rejects(h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { theme: 'paars' } }), (e) => e.status === 400);
  await assert.rejects(h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: {} }), (e) => e.status === 400);
  assert.deepEqual((await h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { theme: 'dark' } })).jsonBody.prefs, { theme: 'dark', name: '' });
  assert.deepEqual(await me('thema@voorbeeld.nl'), { theme: 'dark', name: '' });
  assert.deepEqual(await me('Thema@Voorbeeld.nl'), { theme: 'dark', name: '' });   // hoofdletters maken geen verschil
  assert.deepEqual(await me('ander@voorbeeld.nl'), { theme: 'auto', name: '' });  // per account
  await h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { theme: 'light' } });
  assert.deepEqual(await me('thema@voorbeeld.nl'), { theme: 'light', name: '' });
  // naam: los van het thema te zetten, blijft staan als alleen het thema verandert
  await assert.rejects(h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { name: 'a'.repeat(61) } }), (e) => e.status === 400);
  await assert.rejects(h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { name: 'x@y.nl' } }), (e) => e.status === 400);
  assert.deepEqual((await h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { name: '  Mariko  van  Dam ' } })).jsonBody.prefs, { theme: 'light', name: 'Mariko van Dam' });
  await h.putPrefs({ user: u('thema@voorbeeld.nl'), repo, body: { theme: 'dark' } });
  assert.deepEqual(await me('thema@voorbeeld.nl'), { theme: 'dark', name: 'Mariko van Dam' });
  // Microsoft: een lege naam wordt de eerste keer voorgevuld uit het account; daarna niet meer overschreven
  const ms = (email, claimName) => ({ email, kind: 'microsoft', role: 'gebruiker', instanceId: 'main', claimName });
  assert.equal((await h.me({ user: ms('ms-naam@voorbeeld.nl', 'Rick Voorbeeld'), repo })).jsonBody.prefs.name, 'Rick Voorbeeld');
  await h.putPrefs({ user: ms('ms-naam@voorbeeld.nl'), repo, body: { name: 'Rick' } });
  assert.equal((await h.me({ user: ms('ms-naam@voorbeeld.nl', 'Rick Voorbeeld'), repo })).jsonBody.prefs.name, 'Rick');
  // "gezet door" toont de naam; zonder naam blijft het adres (byName leeg)
  const kid = (await call(h.createChild, { body: { firstName: 'Naamtest', contracts: [K({})] } })).jsonBody;
  await h.putMonthStatus({ user: { ...fixedUser, email: 'thema@voorbeeld.nl' }, repo, body: { childId: kid.id, month: '2026-05', status: 'ingediend' } });
  let st = (await call(h.getSettings)).jsonBody.monthStatus[`${kid.id}|2026-05`];
  assert.deepEqual([st.by, st.byName], ['thema@voorbeeld.nl', 'Mariko van Dam']);
  await h.putMonthStatus({ user: { ...fixedUser, email: 'zonder-naam@voorbeeld.nl' }, repo, body: { childId: kid.id, month: '2026-05', status: 'betaald' } });
  st = (await call(h.getSettings)).jsonBody.monthStatus[`${kid.id}|2026-05`];
  assert.deepEqual([st.by, st.byName], ['zonder-naam@voorbeeld.nl', '']);
  await call(h.deleteChild, { params: { id: kid.id } });
});

test('feestdagen: standaardlijst, eigen keuze en uitzonderingen per datum', async () => {
  const cur = async () => (await call(h.getSettings)).jsonBody.holidays;
  const def = await cur();
  assert.deepEqual(def.openDates, []);
  assert.ok(def.closed.includes('koningsdag') && def.closed.includes('tweedekerstdag'));
  assert.ok(!def.closed.includes('goedevrijdag') && !def.closed.includes('bevrijdingsdag'));   // standaard niet gesloten
  const r = (await call(h.putHolidays, { body: { closed: ['goedevrijdag', 'koningsdag'], openDates: ['2027-04-27', '2027-04-27', '2026-12-25'] } })).jsonBody.holidays;
  assert.deepEqual(r, { closed: ['goedevrijdag', 'koningsdag'], openDates: ['2026-12-25', '2027-04-27'] });   // gesorteerd, zonder dubbele
  assert.deepEqual(await cur(), r);
  await assert.rejects(call(h.putHolidays, { body: { closed: ['sinterklaas'], openDates: [] } }), (e) => e.status === 400);
  await assert.rejects(call(h.putHolidays, { body: { closed: [], openDates: ['2027-02-30'] } }), (e) => e.status === 400);
  await assert.rejects(call(h.putHolidays, { body: { closed: 'koningsdag', openDates: [] } }), (e) => e.status === 400);
  const gebruiker = { email: 'g@voorbeeld.nl', kind: 'local', role: 'gebruiker', instanceId: 'main' };
  await assert.rejects(h.putHolidays({ user: gebruiker, repo, env, params: {}, body: { closed: [], openDates: [] } }), (e) => e.status === 403);
  assert.deepEqual((await call(h.putHolidays, { body: { closed: [], openDates: [] } })).jsonBody.holidays, { closed: [], openDates: [] });   // alles open mag ook
});

test('inloggegevens urensysteem: alleen bij een aangesloten bureau met urensysteem, wachtwoord versleuteld en nooit terug', async () => {
  const admin = require('../src/admin-handlers');
  const { unseal } = require('../src/hours-logins');
  const kenv = { ...env, TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  const put = (body, user = fixedUser) => h.putHoursLogin({ user, repo, env: kenv, params: {}, query: {}, body });
  const linksBefore = await repo.getAgencyLinks();
  const met = (await call(admin.createAgency, { body: { name: 'Bureau Uren', hoursSystem: 'portabase' } })).jsonBody.id;
  const zonder = (await call(admin.createAgency, { body: { name: 'Bureau Zonder Uren' } })).jsonBody.id;
  await repo.setAgencyLinks([{ agencyId: zonder, from: null, to: null }]);
  await assert.rejects(put({ agencyId: met, username: 'mariko', password: 'geheim-1' }), (e) => e.status === 400);    // niet aangesloten
  await assert.rejects(put({ agencyId: zonder, username: 'mariko', password: 'geheim-1' }), (e) => e.status === 400); // geen urensysteem
  await repo.setAgencyLinks([{ agencyId: zonder, from: null, to: null }, { agencyId: met, from: '2026-01-01', to: null }]);
  await assert.rejects(put({ agencyId: met, username: 'mariko' }), (e) => e.status === 400);                         // eerste keer: wachtwoord nodig
  await assert.rejects(put({ agencyId: met, username: '', password: 'x' }), (e) => e.status === 400);
  await assert.rejects(put({ agencyId: met, username: 'mariko', password: 'geheim-1' }, { ...fixedUser, role: 'gebruiker', fixed: false }), (e) => e.status === 403);
  let r = (await put({ agencyId: met, username: ' mariko ', password: 'geheim-1' })).jsonBody;
  assert.deepEqual(r.hoursLogins.map((l) => [l.agencyId, l.username, l.hasPassword]), [[met, 'mariko', true]]);
  assert.ok(!JSON.stringify(r).includes('geheim-1') && !('password' in r.hoursLogins[0]));
  // opgeslagen: versleuteld, niet als platte tekst; alleen bij het eigen bureau te ontsleutelen
  const stored = (await repo.getHoursLogins())[0];
  assert.ok(!JSON.stringify(stored).includes('geheim-1'));
  assert.equal(unseal(stored.password, met, kenv), 'geheim-1');
  assert.throws(() => unseal(stored.password, zonder, kenv));
  // gebruikersnaam wijzigen zonder wachtwoord laat het wachtwoord staan
  await put({ agencyId: met, username: 'mariko2' });
  assert.equal(unseal((await repo.getHoursLogins())[0].password, met, kenv), 'geheim-1');
  // instellingen en export tonen het wachtwoord niet
  const s = (await h.getSettings({ user: fixedUser, repo, env: kenv })).jsonBody;
  assert.deepEqual(s.hoursLogins.map((l) => [l.username, l.hasPassword]), [['mariko2', true]]);
  const exp = JSON.stringify((await admin.exportData({ user: fixedUser, repo, env: kenv, params: {}, query: {} })).jsonBody);
  assert.ok(!exp.includes(stored.password.split('$')[3]) && exp.includes('mariko2'));
  // verwijderen
  assert.deepEqual((await put({ agencyId: met, remove: true })).jsonBody.hoursLogins, []);
  await repo.setAgencyLinks(linksBefore);
});

test('verbinding testen met het urensysteem: inloggen bij een nagebootste Portabase, wachtwoord alleen in het POST-verzoek', async () => {
  const admin = require('../src/admin-handlers');
  const kenv = { ...env, TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  const linksBefore = await repo.getAgencyLinks();
  const id = (await call(admin.createAgency, { body: { name: 'Bureau Portabase Test', hoursSystem: 'portabase' } })).jsonBody.id;
  await repo.setAgencyLinks([...linksBefore, { agencyId: id, from: null, to: null }]);
  const seen = [];
  // nagebootste Portabase: alleen gebruiker 'mariko' met wachtwoord 'goed' komt binnen
  const fake = async (url, init = {}) => {
    seen.push({ url, method: init.method || 'GET', body: init.body || '', cookie: init.headers.cookie });
    const html = (extra = '') => `<form action="x" method="post" name="login"><input type="hidden" name="_token" value="tok123" autocomplete="off">${extra}<input name="password" type="password"></form>`;
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    const u = new URL(url);
    if (u.pathname === '/login' && (init.method || 'GET') === 'GET') return resp(200, html(seen.some((x) => x.method === 'POST' && !x.ok) ? '<div class="alert alert-danger">Ongeldige gebruikersnaam of wachtwoord.</div>' : ''));
    if (u.pathname === '/login') {
      const f = new URLSearchParams(init.body), ok = f.get('_token') === 'tok123' && f.get('username') === 'mariko' && f.get('password') === 'goed';
      seen[seen.length - 1].ok = ok;
      return resp(302, '', { location: ok ? `${u.origin}/dashboard` : `${u.origin}/login` });
    }
    if (u.pathname === '/dashboard') return resp(200, '<h1>Welkom</h1>');
    return resp(404, '');
  };
  const t = (now, extra = {}) => h.testHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id }, now, fetchImpl: fake, ...extra });
  await assert.rejects(t(new Date('2026-12-01T10:00:00Z')), (e) => e.status === 404);   // nog geen gegevens
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, username: 'mariko', password: 'fout' } });
  await assert.rejects(t(new Date('2026-12-01T10:00:00Z')), (e) => e.status === 400);   // nog geen URL
  await call(admin.updateAgency, { params: { id }, body: { hoursUrl: 'https://test.opvanguren.nl' } });
  await assert.rejects(h.testHoursLogin({ user: { ...fixedUser, role: 'gebruiker', fixed: false }, repo, env: kenv, body: { agencyId: id }, fetchImpl: fake }), (e) => e.status === 403);
  let r = (await t(new Date('2026-12-01T10:00:00Z'))).jsonBody;
  assert.equal(r.ok, false);
  assert.match(r.message, /Ongeldige gebruikersnaam of wachtwoord/);
  assert.equal(r.hoursLogins.find((l) => l.agencyId === id).lastTest.ok, false);
  await assert.rejects(t(new Date('2026-12-01T10:00:10Z')), (e) => e.status === 429);   // te snel opnieuw
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, username: 'mariko', password: 'goed' } });   // nieuw wachtwoord: nieuwe test mag meteen
  seen.length = 0;
  r = (await t(new Date('2026-12-01T10:00:20Z'))).jsonBody;
  assert.deepEqual([r.ok, r.message], [true, 'Inloggen bij het urensysteem is gelukt.']);
  assert.ok(!JSON.stringify(r).includes('goed"') && !JSON.stringify(r).includes(':goed'));
  // het wachtwoord gaat alleen in het POST-verzoek naar /login, met de sessiecookie
  assert.deepEqual(seen.map((x) => `${x.method} ${new URL(x.url).pathname}`), ['GET /login', 'POST /login', 'GET /dashboard']);
  assert.ok(seen[1].body.includes('password=goed') && seen[1].cookie.includes('__Host-portabase_session=s1'));
  assert.ok(!seen[0].url.includes('goed') && !seen[2].url.includes('goed'));
  // niet bereikbaar
  r = (await t(new Date('2026-12-01T10:01:00Z'), { fetchImpl: async () => { throw new Error('ENOTFOUND'); } })).jsonBody;
  assert.equal(r.ok, false); assert.match(r.message, /niet bereikbaar/);
  // de uitkomst staat ook in de instellingen
  assert.equal((await h.getSettings({ user: fixedUser, repo, env: kenv })).jsonBody.hoursLogins.find((l) => l.agencyId === id).lastTest.ok, false);
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, remove: true } });
  await repo.setAgencyLinks(linksBefore);
});

test('vergelijken met Portabase: op contractnummer en anders op naam; gelijk, verschil, ontbreekt, verzonden, twijfel en alleen in Portabase; alleen lezen', async () => {
  const admin = require('../src/admin-handlers');
  const kenv = { ...env, TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  const linksBefore = await repo.getAgencyLinks();
  const id = (await call(admin.createAgency, { body: { name: 'Bureau Vergelijk', hoursSystem: 'portabase', hoursUrl: 'https://vergelijk.opvanguren.nl' } })).jsonBody.id;
  await repo.setAgencyLinks([...linksBefore, { agencyId: id, from: null, to: null }]);
  const KN = (number) => K({ number, agencyId: id, start: '2027-01-01', end: '2027-12-31' });
  const mk = async (firstName, lastName, number) => (await call(h.createChild, { body: { firstName, lastName, contracts: [KN(number)] } })).jsonBody;
  const a = await mk('Anna', 'Appel', '2027.00001'), b = await mk('Bram', 'Boom', '2027.00002'), c = await mk('Cas', 'Cor', '2027.00003');
  const d = await mk('Dirk', 'Dam', '2027.00004'), e = await mk('Eva', 'Eik', ''), f = await mk('Fien', 'Vos', '2027.00077'), g = await mk('Gijs', 'Gans', '');
  // zonder gastouderbureau (zoals na de Excel-import): wordt overgeslagen, ook als de naam in Portabase staat, maar wel gemeld
  const noAg = async (firstName, lastName) => (await call(h.createChild, { body: { firstName, lastName, contracts: [K({ start: '2027-01-01', end: '2027-12-31' })] } })).jsonBody;
  const iris = await noAg('Iris', 'IJs'), karel = await noAg('Karel', 'Kers');
  const lies = await mk('Lies', 'Laan', '');   // registratie al verwerkt in Portabase (staat onder Verwerkte uren)
  await repo.setMonthStatus(d.id, '2027-03', 'betaald', 'x', '2027-04-01T00:00:00Z');   // betaald blijft betaald
  await repo.setMonthStatus(b.id, '2027-03', 'ingediend', 'x', '2027-04-01T00:00:00Z');   // Bram is afgekeurd: status gaat terug
  const add = (child, date, start, end) => call(h.createEntry, { body: { date, contractId: child.contracts[0].id, start, end } });
  await add(a, '2027-03-02', '09:00', '17:00'); await add(a, '2027-03-03', '07:30', '08:30'); await add(a, '2027-03-03', '15:00', '18:00');
  await add(b, '2027-03-02', '08:00', '12:00'); await add(b, '2027-03-04', '08:00', '12:00');
  await add(c, '2027-03-05', '08:00', '12:00'); await add(e, '2027-03-05', '08:00', '12:00'); await add(f, '2027-03-08', '13:00', '17:00');
  await add(karel, '2027-03-05', '08:00', '12:00');
  await add(a, '2027-04-01', '08:00', '12:00');   // andere maand telt niet mee
  // nagebootste Portabase met verzonnen registraties voor maart 2027
  const reg = (days, status = 'Nieuw') => `<span><label>Contractnummer</label><span>x</span></span><span><label>Status</label><span>${status}</span></span><form><registration-editor :days="${JSON.stringify(days).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></registration-editor></form>`;
  const day = (...blocks) => ({ entries: blocks.length ? blocks.map(([x, y]) => ({ startTime: x, endTime: y, comment: '', hours: 1 })) : [{ startTime: '', endTime: '', comment: '', hours: null }] });
  const row = (period, nr, name, rid, edit = true) => `<tr><td>${period}</td><td>${nr}</td><td>Ouder</td><td>${name}</td><td></td><td><a href="https://vergelijk.opvanguren.nl/mijn-uren/urenregistraties/${rid}${edit ? '/wijzigen' : ''}">x</a></td></tr>`;
  const pages = {
    '/mijn-uren/urenregistraties': `<table><thead><tr><th>Periode</th><th>Contractnummer</th><th>Ouder(s)</th><th><span>Naam kind</span><span>Kind</span></th><th>Uren</th><th>Opties</th></tr></thead><tbody>
      ${row('mrt 2027', '2027.00001', 'Anna Appel', 101)}${row('mrt 2027', '2027.00002', 'Bram Boom', 102)}${row('mrt 2027', '2027.00004', 'Dirk Dam', 104, false)}
      ${row('mrt 2027', '2027.00005', 'Eva Maria Eik', 105)}${row('mrt 2027', '2027.00006', 'Fien Vos', 106)}
      ${row('mrt 2027', '2027.00007', 'Gijs Gans', 107)}${row('mrt 2027', '2027.00008', 'Gijs Gans', 108)}
      ${row('mrt 2027', '2027.00009', 'Iris IJs', 109, false)}${row('feb 2027', '2027.00003', 'Cas Cor', 99)}
    </tbody></table>`,
    '/mijn-uren/urenregistraties/toevoegen': `<form method="POST" action="https://vergelijk.opvanguren.nl/mijn-uren/urenregistraties"><input name="_token" type="hidden" value="t2"><create-registration-form :contracts="${JSON.stringify([{ id: 503, start_date: '2026-12-31T23:00:00.000000Z', end_date: '2027-12-30T23:00:00.000000Z', description: '2027.00003 - Cas Cor' }]).replace(/"/g, '&quot;')}"></create-registration-form></form>`,
    '/mijn-uren/urenregistraties/verwerkt': `<table><thead><tr><th>Periode</th><th>Contractnummer</th><th>Ouder(s)</th><th>Naam kind</th><th>Uren</th><th>Opties</th></tr></thead><tbody>${row('mrt 2027', '2027.00010', 'Lies Laan', 110, false)}${row('feb 2027', '2027.00001', 'Anna Appel', 90, false)}</tbody></table>`,
    '/mijn-uren/urenregistraties/101/wijzigen': reg({ '2027-03-01': day(), '2027-03-02': day(['09:00', '17:00']), '2027-03-03': day(['15:00', '18:00'], ['7:30', '8:30']) }),
    '/mijn-uren/urenregistraties/102/wijzigen': reg({ '2027-03-02': day(['08:00', '12:30']), '2027-03-06': day(['08:00', '09:00']) }, 'Afgekeurd'),
    '/mijn-uren/urenregistraties/105/wijzigen': reg({ '2027-03-05': day(['08:00', '12:00']) }),
    '/mijn-uren/urenregistraties/106/wijzigen': reg({ '2027-03-08': day(['13:00', '17:00']) }),
  };
  const seen = [];
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    seen.push(`${method} ${u.pathname}`);
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    return pages[u.pathname] ? resp(200, pages[u.pathname]) : resp(404, '');
  };
  const cmp = (extra = {}) => h.comparePortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03' }, fetchImpl: fake, ...extra });
  await assert.rejects(cmp(), (x) => x.status === 400);   // nog geen inloggegevens
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, username: 'gastouder', password: 'pw' } });
  await assert.rejects(cmp({ user: { ...fixedUser, role: 'gebruiker', fixed: false } }), (x) => x.status === 403);
  await assert.rejects(cmp({ body: { agencyId: id, month: '2027-3' } }), (x) => x.status === 400);
  const r = (await cmp()).jsonBody;
  const by = Object.fromEntries(r.results.map((x) => [x.child, x]));
  assert.deepEqual(r.results.map((x) => [x.child, x.contractNumber, x.status, x.matchedBy]), [
    ['Anna Appel', '2027.00001', 'gelijk', 'nummer'], ['Bram Boom', '2027.00002', 'verschil', 'nummer'], ['Cas Cor', '2027.00003', 'ontbreekt', null],
    ['Dirk Dam', '2027.00004', 'verzonden', 'nummer'], ['Eva Eik', '2027.00005', 'gelijk', 'naam'], ['Fien Vos', '2027.00006', 'gelijk', 'naam'],
    ['Gijs Gans', null, 'twijfel', null], ['Iris IJs', '2027.00009', 'alleen-portabase', null], ['Lies Laan', '2027.00010', 'verwerkt', 'naam']]);
  // al verzonden of verwerkt: status 'Uren ingediend' in de app; 'betaald' blijft staan; de anderen krijgen geen status
  assert.equal(r.monthStatus[`${lies.id}|2027-03`].status, 'ingediend');
  assert.equal(r.monthStatus[`${d.id}|2027-03`].status, 'betaald');
  assert.equal(r.monthStatus[`${a.id}|2027-03`], undefined);
  assert.equal(by['Bram Boom'].rejected, true); assert.equal(by['Anna Appel'].rejected, undefined);
  assert.equal(r.monthStatus[`${b.id}|2027-03`], undefined);
  assert.equal(by['Iris IJs'].appHours, null);
  assert.ok(r.noAgency.includes('Iris IJs') && r.noAgency.includes('Karel Kers') && !r.noAgency.includes('Anna Appel'));
  assert.equal(by['Anna Appel'].appHours, 12); assert.equal(by['Anna Appel'].portabaseHours, 12);
  assert.deepEqual(by['Bram Boom'].diffs, [
    { date: '2027-03-02', app: ['08:00-12:00'], portabase: ['08:00-12:30'] },
    { date: '2027-03-04', app: ['08:00-12:00'], portabase: [] },
    { date: '2027-03-06', app: [], portabase: ['08:00-09:00'] }]);
  assert.equal(by['Fien Vos'].appContractNumber, '2027.00077');   // nummer in de app wijkt af, gekoppeld op naam
  assert.deepEqual(by['Gijs Gans'].candidates, ['2027.00007', '2027.00008']);
  assert.equal(by['Cas Cor'].creatable, true);   // het contract staat in Portabase: de app kan de registratie aanmaken
  assert.deepEqual(by['Cas Cor'].diffs, [{ date: '2027-03-05', app: ['08:00-12:00'], portabase: [] }]);
  // alleen lezen: na het inloggen uitsluitend GET-verzoeken, en nooit naar verzenden
  assert.ok(seen.filter((x) => !x.endsWith('/login')).every((x) => x.startsWith('GET ')));
  assert.ok(!seen.some((x) => x.includes('verzenden')));
  assert.deepEqual(seen.slice(3).sort(), ['GET /mijn-uren/urenregistraties', ...[101, 102, 105, 106].map((n) => `GET /mijn-uren/urenregistraties/${n}/wijzigen`), 'GET /mijn-uren/urenregistraties/toevoegen', 'GET /mijn-uren/urenregistraties/verwerkt'].sort());
  // gegevens kloppen niet: foutmelding, en daarna niet opnieuw proberen tot de verbinding weer is getest
  const wrong = async (url, init = {}) => { const u = new URL(url); if (u.pathname === '/login' && init.method === 'POST') return new Response('', { status: 302, headers: { location: `${u.origin}/login` } }); return fake(url, init); };
  await assert.rejects(cmp({ fetchImpl: wrong }), (x) => x.status === 502 && /Inloggen mislukt/.test(x.message));
  await assert.rejects(cmp(), (x) => x.status === 400 && /vorige keer/.test(x.message));
  for (const ch of [a, b, c, d, e, f, g, iris, karel, lies]) { await repo.setMonthStatus(ch.id, '2027-03', 'geen'); await call(h.deleteChild, { params: { id: ch.id } }); }
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, remove: true } });
  await repo.setAgencyLinks(linksBefore);
});

test('invullen in Portabase: maakt de registratie gelijk aan de app, houdt opmerkingen, alleen wijzigbare registraties, nooit verzenden', async () => {
  const admin = require('../src/admin-handlers');
  const kenv = { ...env, TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  const linksBefore = await repo.getAgencyLinks();
  const id = (await call(admin.createAgency, { body: { name: 'Bureau Invullen', hoursSystem: 'portabase', hoursUrl: 'https://invul.opvanguren.nl' } })).jsonBody.id;
  await repo.setAgencyLinks([...linksBefore, { agencyId: id, from: null, to: null }]);
  const KN = (number) => K({ number, agencyId: id, start: '2027-01-01', end: '2027-12-31' });
  const mk = async (firstName, lastName, number) => (await call(h.createChild, { body: { firstName, lastName, contracts: [KN(number)] } })).jsonBody;
  const a = await mk('Anna', 'Appel', ''), d = await mk('Dirk', 'Dam', '2027.00004'), g = await mk('Gijs', 'Gans', ''), e = await mk('Eva', 'Eik', ''), o = await mk('Olaf', 'Oud', '');
  const add = (child, date, start, end, note = '') => call(h.createEntry, { body: { date, contractId: child.contracts[0].id, start, end, note } });
  await add(e, '2027-03-09', '08:00', '17:30'); await add(o, '2027-03-09', '08:00', '09:00');
  await add(a, '2027-03-02', '08:00', '12:00', 'privé notitie'); await add(a, '2027-03-03', '15:00', '18:00'); await add(a, '2027-03-03', '07:30', '08:30');
  // nagebootste Portabase die opslaan echt verwerkt (maart 2027 heeft 31 dagen)
  const dates = Array.from({ length: 31 }, (_, i) => `2027-03-${String(i + 1).padStart(2, '0')}`);
  const store = { 101: { '2027-03-02': [{ startTime: '08:00', endTime: '12:30', comment: 'ophalen door opa' }], '2027-03-06': [{ startTime: '08:00', endTime: '09:00', comment: '' }] } };
  let ignoreSave = false; const posts = [];
  const page = (rid) => {
    const days = Object.fromEntries(dates.map((dt) => [dt, { entries: store[rid][dt] || [{ startTime: '', endTime: '', comment: '', hours: null }] }]));
    return `<form method="POST" action="https://invul.opvanguren.nl/mijn-uren/urenregistraties/${rid}" accept-charset="UTF-8"><input name="_method" type="hidden" value="PUT"><input name="_token" type="hidden" value="tok-${rid}"><registration-editor :days="${JSON.stringify(days).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></registration-editor></form>`;
  };
  const row = (nr, name, rid, edit = true) => `<tr><td>mrt 2027</td><td>${nr}</td><td>O</td><td>${name}</td><td></td><td><a href="https://invul.opvanguren.nl/mijn-uren/urenregistraties/${rid}${edit ? '/wijzigen' : ''}">x</a></td></tr>`;
  const created = [], sent = new Set();
  const contracts = [{ id: 505, start_date: '2026-12-31T23:00:00.000000Z', end_date: '2027-12-30T23:00:00.000000Z', description: '2027.00005 - Eva Maria Eik' },
    { id: 506, start_date: '2025-12-31T23:00:00.000000Z', end_date: '2026-12-30T23:00:00.000000Z', description: '2026.00006 - Olaf Oud' },   // afgelopen contract
    { id: 511, start_date: '2026-12-31T23:00:00.000000Z', end_date: '2027-12-30T23:00:00.000000Z', description: '2027.00011 - Zoe Zon' }];
  const toevoegen = `<form method="POST" action="https://invul.opvanguren.nl/mijn-uren/urenregistraties"><input name="_token" type="hidden" value="tok-new"><create-registration-form :contracts="${JSON.stringify(contracts).replace(/"/g, '&quot;')}"></create-registration-form></form>`;
  const listOf = () => `<table><thead><tr><th>Periode</th><th>Contractnummer</th><th>Ouder(s)</th><th>Naam kind</th><th>Uren</th><th>Opties</th></tr></thead><tbody>
    ${row('2027.00001', 'Anna Appel', 101)}${row('2027.00004', 'Dirk Dam', 104, false)}${row('2027.00007', 'Gijs Gans', 107)}${row('2027.00008', 'Gijs Gans', 108)}${created.map((x) => row(x.nr, x.name, x.rid, !sent.has(String(x.rid)))).join('')}</tbody></table>`;
  const seen = [];
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    seen.push(`${method} ${u.pathname}`);
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': 's=1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'ok');
    if (u.pathname === '/mijn-uren/urenregistraties' && method === 'GET') return resp(200, listOf());
    if (u.pathname === '/mijn-uren/urenregistraties/toevoegen') return resp(200, toevoegen);
    if (u.pathname === '/mijn-uren/urenregistraties' && method === 'POST') {
      const f = new URLSearchParams(init.body); posts.push(f);
      const c = contracts.find((x) => String(x.id) === f.get('contract_id'));
      if (f.get('_token') !== 'tok-new' || f.get('year') !== '2027' || f.get('month') !== '3' || !c) return resp(302, '', { location: `${u.origin}/mijn-uren/urenregistraties/toevoegen` });
      const rid = 200 + created.length; created.push({ nr: c.description.slice(0, 10), name: c.description.slice(13), rid }); store[rid] = {};
      return resp(302, '', { location: `${u.origin}/mijn-uren/urenregistraties/${rid}/wijzigen` });
    }
    const m = /^\/mijn-uren\/urenregistraties\/(\d+)(\/wijzigen)?$/.exec(u.pathname);
    if (m && method === 'GET' && m[2] && store[m[1]]) return resp(200, page(m[1]));
    const v2 = /^\/mijn-uren\/urenregistraties\/(\d+)\/verzenden$/.exec(u.pathname);
    if (v2 && method === 'GET') return resp(200, `<div class="message alert alert-info"><form method="POST" action="https://invul.opvanguren.nl/mijn-uren/urenregistraties/${v2[1]}/verzenden" accept-charset="UTF-8"><input name="_token" type="hidden" value="tok-send"><h3>Bevestiging</h3><button type="submit">Doorgaan</button></form></div>`);
    if (v2 && method === 'POST') { if (new URLSearchParams(init.body).get('_token') === 'tok-send') sent.add(v2[1]); return resp(302, '', { location: `${u.origin}/mijn-uren/urenregistraties` }); }
    if (m && method === 'POST' && !m[2]) {
      const f = new URLSearchParams(init.body); posts.push(f);
      if (f.get('_method') !== 'PUT' || f.get('_token') !== `tok-${m[1]}`) return resp(419, '');
      if (!ignoreSave) {
        const next = {};
        for (const [k, val] of f) { const x = /^hours\[(.+?)\]\[(\d+)\]\[(\w+)\]$/.exec(k); if (x) { ((next[x[1]] ||= [])[x[2]] ||= {})[x[3] === 'start' ? 'startTime' : x[3] === 'end' ? 'endTime' : x[3]] = val; } }
        store[m[1]] = Object.fromEntries(Object.entries(next).map(([dt, l]) => [dt, l.filter((e) => e.startTime || e.endTime || e.comment)]).filter(([, l]) => l.length));
      }
      return resp(302, '', { location: `${u.origin}/mijn-uren/urenregistraties` });
    }
    return resp(404, '');
  };
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, username: 'gastouder', password: 'pw' } });
  const fill = (contractNumbers, extra = {}) => h.fillPortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03', contractNumbers }, fetchImpl: fake, ...extra });
  await assert.rejects(fill([]), (x) => x.status === 400);
  await assert.rejects(fill(['2027.00001'], { user: { ...fixedUser, role: 'gebruiker', fixed: false } }), (x) => x.status === 403);
  const r = (await fill(['2027.00001', '2027.00004', '2027.00007', '2099.99999'])).jsonBody.results;
  assert.deepEqual(r.map((x) => [x.contractNumber, x.ok]), [['2027.00001', true], ['2027.00004', false], ['2027.00007', false], ['2099.99999', false]]);
  assert.match(r[1].message, /verzonden/); assert.match(r[2].message, /eenduidig/);
  // Portabase staat nu gelijk aan de app; de opmerking van 2 maart is gebleven, de notitie uit de app is niet meegestuurd, 6 maart is leeg
  assert.deepEqual(store[101]['2027-03-02'], [{ day: '2027-03-02', startTime: '08:00', endTime: '12:00', comment: 'ophalen door opa' }]);
  assert.deepEqual(store[101]['2027-03-03'].map((x) => `${x.startTime}-${x.endTime}`), ['07:30-08:30', '15:00-18:00']);
  assert.equal(store[101]['2027-03-06'], undefined);
  assert.equal(posts.length, 1);
  // aanmaken: Eva heeft nog geen registratie; haar contract staat in Portabase (gekoppeld op naam), dat van Olaf is afgelopen
  const cmp0 = (await h.comparePortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03' }, fetchImpl: fake })).jsonBody.results;
  assert.deepEqual(['Eva Eik', 'Olaf Oud'].map((n) => { const x = cmp0.find((y) => y.child === n); return [x.status, x.contractNumber, !!x.creatable]; }), [['ontbreekt', '2027.00005', true], ['ontbreekt', null, false]]);
  const rc = (await fill(['2027.00005'])).jsonBody.results[0];
  assert.deepEqual([rc.ok, rc.created], [true, true]); assert.match(rc.message, /Aangemaakt/);
  assert.deepEqual(store[200]['2027-03-09'].map((x) => `${x.startTime}-${x.endTime}`), ['08:00-17:30']);
  assert.equal((await fill(['2027.00005'])).jsonBody.results[0].created, false);   // tweede keer: niet nog eens aanmaken
  assert.equal(created.length, 1);
  posts.splice(1);
  assert.equal([...posts[0].keys()].filter((k) => k.endsWith('[day]')).length, 32);   // alle 31 dagen, 3 maart met twee blokken
  assert.ok(![...posts[0].values()].some((x) => x.includes('privé')));
  assert.ok(!seen.some((x) => x.includes('verzenden')));
  const cmp = (await h.comparePortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03' }, fetchImpl: fake })).jsonBody.results;
  assert.equal(cmp.find((x) => x.child === 'Anna Appel').status, 'gelijk');
  // Portabase neemt het niet over: dat wordt gemeld
  await add(a, '2027-03-10', '08:00', '09:00'); ignoreSave = true;
  const r2 = (await fill(['2027.00001'])).jsonBody.results[0];
  assert.equal(r2.ok, false); assert.match(r2.message, /nog anders/);
  // verzenden naar de ouder: alleen als Portabase gelijk is aan de app; daarna status 'Uren ingediend'
  const send = (contractNumbers, extra = {}) => h.sendPortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03', contractNumbers }, fetchImpl: fake, ...extra });
  await assert.rejects(send([]), (x) => x.status === 400);
  await assert.rejects(send(['2027.00005'], { user: { ...fixedUser, role: 'gebruiker', fixed: false } }), (x) => x.status === 403);
  const s1 = (await send(['2027.00001', '2027.00004', '2027.00005'])).jsonBody;
  assert.deepEqual(s1.results.map((x) => [x.contractNumber, x.ok]), [['2027.00001', false], ['2027.00004', false], ['2027.00005', true]]);
  assert.match(s1.results[0].message, /niet gelijk/); assert.match(s1.results[1].message, /Al verzonden/);
  assert.deepEqual([...sent], ['200']);   // Anna is niet gelijk (10 maart ontbreekt in Portabase): niet verzonden
  assert.equal(s1.monthStatus[`${e.id}|2027-03`].status, 'ingediend');
  assert.equal(s1.monthStatus[`${a.id}|2027-03`], undefined);
  assert.match((await send(['2027.00005'])).jsonBody.results[0].message, /Al verzonden/);
  assert.ok(!seen.some((x) => x.startsWith('POST') && x.includes('verzenden') && !x.endsWith('/200/verzenden')));
  // de gewone send weigert verzenden altijd
  const sess = await require('../src/portabase').openSession({ baseUrl: 'https://invul.opvanguren.nl', username: 'x', password: 'y', fetchImpl: fake });
  await assert.rejects(sess.send('/mijn-uren/urenregistraties/101/verzenden', []), /nooit/);
  // 0-registratie: zonder uren alleen invullen en verzenden als de 0-registratie aanstaat; dan een lege registratie aanmaken en verzenden
  ignoreSave = false;
  const z = await mk('Zoe', 'Zon', '2027.00011');
  const zc = (await h.comparePortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03' }, fetchImpl: fake })).jsonBody.results.find((x) => x.child === 'Zoe Zon');
  assert.deepEqual([zc.status, zc.creatable, zc.zero, zc.appHours], ['ontbreekt', true, false, 0]);
  const z1 = (await fill(['2027.00011'])).jsonBody.results[0];
  assert.equal(z1.ok, false); assert.match(z1.message, /0-registratie/);
  assert.equal(created.length, 1);   // niets aangemaakt
  await call(h.putZeroReg, { body: { childId: z.id, month: '2027-03', zero: true } });
  assert.equal((await h.comparePortabase({ user: fixedUser, repo, env: kenv, body: { agencyId: id, month: '2027-03' }, fetchImpl: fake })).jsonBody.results.find((x) => x.child === 'Zoe Zon').zero, true);
  const z2 = (await fill(['2027.00011'])).jsonBody.results[0];
  assert.deepEqual([z2.ok, z2.created], [true, true]);
  assert.deepEqual(store[201], {});   // alle dagen leeg
  const z3 = (await send(['2027.00011'])).jsonBody;
  assert.equal(z3.results[0].ok, true); assert.ok(sent.has('201'));
  assert.equal(z3.monthStatus[`${z.id}|2027-03`].status, 'ingediend');
  await repo.setMonthStatus(z.id, '2027-03', 'geen'); await call(h.putZeroReg, { body: { childId: z.id, month: '2027-03', zero: false } });
  await repo.setMonthStatus(e.id, '2027-03', 'geen');
  for (const ch of [a, d, g, e, o, z]) await call(h.deleteChild, { params: { id: ch.id } });
  await h.putHoursLogin({ user: fixedUser, repo, env: kenv, body: { agencyId: id, remove: true } });
  await repo.setAgencyLinks(linksBefore);
});

test('naam bij het toevoegen van een gebruiker: wordt de beginnaam, de persoon kan hem zelf aanpassen, een eigen naam blijft staan', async () => {
  const admin = require('../src/admin-handlers');
  const prefsName = async (email) => (await repo.getUserPrefs(email)).name;
  // lokaal account
  await assert.rejects(call(h.createAccount, { body: { email: 'naam-lokaal@voorbeeld.nl', role: 'gebruiker', name: 'a@b' } }), (e) => e.status === 400);
  await call(h.createAccount, { body: { email: 'naam-lokaal@voorbeeld.nl', role: 'gebruiker', name: ' Anna  Appel ' } });
  assert.equal(await prefsName('naam-lokaal@voorbeeld.nl'), 'Anna Appel');
  assert.equal((await call(h.listAccounts)).jsonBody.find((a) => a.email === 'naam-lokaal@voorbeeld.nl').name, 'Anna Appel');
  // de persoon past hem zelf aan; daarna wordt hij niet meer overschreven
  await h.putPrefs({ user: { email: 'naam-lokaal@voorbeeld.nl', kind: 'local' }, repo, body: { name: 'Anna' } });
  assert.equal((await call(h.listAccounts)).jsonBody.find((a) => a.email === 'naam-lokaal@voorbeeld.nl').name, 'Anna');
  // Microsoft-gebruiker (toegestane gebruikers): naam bij het nieuwe adres
  const before = (await call(h.getSettings)).jsonBody.users;
  const r = (await call(h.putUsers, { body: { users: [...before, 'naam-ms@voorbeeld.nl'], names: { 'Naam-MS@voorbeeld.nl': 'Bram Boom' } } })).jsonBody;
  assert.equal(r.userNames['naam-ms@voorbeeld.nl'], 'Bram Boom');
  assert.equal((await call(h.getSettings)).jsonBody.userNames['naam-ms@voorbeeld.nl'], 'Bram Boom');
  await assert.rejects(call(h.putUsers, { body: { users: before, names: { 'x@voorbeeld.nl': 'a'.repeat(61) } } }), (e) => e.status === 400);
  // beheerder toevoegen bij een organisatie (Admin): naam alleen als er nog geen is
  const org = (await call(admin.createOrganisation, { body: { name: 'Naamorg' } })).jsonBody.organisation;
  await call(admin.addOrganisationManager, { params: { id: org.id }, body: { email: 'naam-ms@voorbeeld.nl', login: 'microsoft', name: 'Iemand Anders' } });
  assert.equal(await prefsName('naam-ms@voorbeeld.nl'), 'Bram Boom');
  const first = (await call(admin.addOrganisationManager, { params: { id: org.id }, body: { email: 'naam-nieuw@voorbeeld.nl', login: 'microsoft', name: 'Cas Cor' } })).jsonBody;
  assert.deepEqual([first.alreadyMember, first.previousRole], [false, null]);
  // nogmaals toevoegen: meldt dat het adres al beheerder was (er verandert niets)
  const again = (await call(admin.addOrganisationManager, { params: { id: org.id }, body: { email: 'naam-nieuw@voorbeeld.nl', login: 'microsoft' } })).jsonBody;
  assert.deepEqual([again.alreadyMember, again.previousRole], [true, 'beheerder']);
  // een gewone gebruiker als beheerder toevoegen: was al lid als gebruiker, is nu beheerder
  await repo.saveMembership({ orgId: org.id, email: 'naam-gebruiker@voorbeeld.nl', role: 'gebruiker', createdAt: '2026-01-01T00:00:00Z', source: 'test' });
  const up = (await call(admin.addOrganisationManager, { params: { id: org.id }, body: { email: 'naam-gebruiker@voorbeeld.nl', login: 'microsoft' } })).jsonBody;
  assert.deepEqual([up.alreadyMember, up.previousRole], [true, 'gebruiker']);
  assert.equal((await repo.getMembership(org.id, 'naam-gebruiker@voorbeeld.nl')).role, 'beheerder');
  assert.equal(await prefsName('naam-nieuw@voorbeeld.nl'), 'Cas Cor');
  await call(h.putUsers, { body: { users: before } });
});

test('wachtwoord vergeten: mail met link, code één keer en kort geldig, altijd dezelfde melding, nooit het wachtwoord terug', async () => {
  const mailEnv = { ...env, ACS_CONNECTION: 'endpoint=https://test.communication.azure.com/;accesskey=' + Buffer.from('geheim').toString('base64'), MAIL_FROM: 'noreply@voorbeeld.nl', APP_URL: 'https://app.voorbeeld.nl/' };
  const sent = [];
  const sendMailImpl = async (m) => { sent.push(m); };
  const forgot = (email, now = new Date('2027-05-01T10:00:00Z'), e = mailEnv) => h.forgotPassword({ repo, env: e, body: { email }, now, sendMailImpl });
  // niet ingesteld: duidelijke melding
  assert.equal((await h.passwordResetInfo({ env })).jsonBody.available, false);
  assert.equal((await h.passwordResetInfo({ env: mailEnv })).jsonBody.available, true);
  await assert.rejects(forgot('reset@voorbeeld.nl', undefined, env), (x) => x.status === 503);
  // account aanmaken
  const { tempPassword } = (await call(h.createAccount, { body: { email: 'reset@voorbeeld.nl', role: 'gebruiker' } })).jsonBody;
  const login = (password) => h.login({ repo, body: { email: 'reset@voorbeeld.nl', password } });
  const sess = await login(tempPassword);
  // onbekend adres en bekend adres: dezelfde melding; alleen voor het bekende adres een mail
  const a = (await forgot('onbekend@voorbeeld.nl')).jsonBody, b = (await forgot(' Reset@Voorbeeld.nl ')).jsonBody;
  assert.deepEqual(a, b);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'reset@voorbeeld.nl');
  const token = decodeURIComponent(/\?reset=([^\s"<]+)/.exec(sent[0].text)[1]);
  assert.ok(sent[0].text.startsWith('Hallo') && sent[0].text.includes('https://app.voorbeeld.nl/?reset=') && sent[0].html.includes('href='));
  assert.ok(!JSON.stringify(b).includes(token));   // de code staat alleen in de mail
  // binnen 2 minuten geen tweede mail
  await forgot('reset@voorbeeld.nl', new Date('2027-05-01T10:01:00Z'));
  assert.equal(sent.length, 1);
  // te zwak wachtwoord: geweigerd, de link blijft geldig
  const reset = (t, password, now = new Date('2027-05-01T10:10:00Z')) => h.resetPassword({ repo, body: { token: t, password }, now });
  await assert.rejects(reset(token, 'kort'), (x) => x.status === 400);
  await assert.rejects(reset('verkeerd', 'Zonnige-Herfstdag-1977'), (x) => x.status === 400 && /link/.test(x.message));
  // goed: nieuw wachtwoord werkt, oud niet, sessies vervallen, de link werkt niet nog eens
  assert.equal((await reset(token, 'Zonnige-Herfstdag-1977')).status, 200);
  await assert.rejects(login(tempPassword), (x) => x.status === 401);
  assert.equal((await login('Zonnige-Herfstdag-1977')).status, 200);
  assert.equal((await repo.getAccount('reset@voorbeeld.nl')).mustChange, false);
  await assert.rejects(reset(token, 'Blauwe-Fiets-Rijdt-88'), (x) => x.status === 400);
  assert.ok(sess);
  // verlopen link (na 30 minuten)
  await forgot('reset@voorbeeld.nl', new Date('2027-05-01T11:00:00Z'));
  const token2 = decodeURIComponent(/\?reset=([^\s"<]+)/.exec(sent[1].text)[1]);
  await assert.rejects(reset(token2, 'Blauwe-Fiets-Rijdt-88', new Date('2027-05-01T11:31:00Z')), (x) => x.status === 400 && x.extra.code === 'link_expired');
  // een nieuwe aanvraag maakt een oudere link ongeldig
  await forgot('reset@voorbeeld.nl', new Date('2027-05-01T12:00:00Z'));
  await assert.rejects(reset(token2, 'Blauwe-Fiets-Rijdt-88', new Date('2027-05-01T12:05:00Z')), (x) => x.status === 400);
  // versturen mislukt: de gebruiker krijgt dezelfde melding
  const failing = async () => { throw new Error('status 401'); };
  assert.equal((await h.forgotPassword({ repo, env: mailEnv, body: { email: 'reset@voorbeeld.nl' }, now: new Date('2027-05-01T13:00:00Z'), sendMailImpl: failing })).status, 200);
});

test('welkomstmail: link om zelf een wachtwoord te kiezen, 7 dagen geldig, en met het e-mailadres te vernieuwen', async () => {
  const admin = require('../src/admin-handlers');
  const mailEnv = { ...env, ACS_CONNECTION: 'endpoint=https://test.communication.azure.com/;accesskey=' + Buffer.from('geheim').toString('base64'), MAIL_FROM: 'noreply@voorbeeld.nl', APP_URL: 'https://app.voorbeeld.nl' };
  const sent = [];
  const sendMailImpl = async (m) => { sent.push(m); };
  const tokenOf = (m) => decodeURIComponent(/\?reset=([^\s"<]+)/.exec(m.text)[1]);
  const t0 = new Date('2027-06-01T10:00:00Z'), at = (min) => new Date(t0.getTime() + min * 60 * 1000);
  // zonder mail-instellingen: geen mail, wel het tijdelijke wachtwoord
  const plain = (await call(h.createAccount, { body: { email: 'welkom0@voorbeeld.nl' } })).jsonBody;
  assert.ok(plain.tempPassword); assert.equal(plain.welcomeSent, false); assert.equal(sent.length, 0);
  // met mail: welkomstmail, en het tijdelijke wachtwoord blijft als reserve
  const r = (await call(h.createAccount, { env: mailEnv, now: t0, sendMailImpl, body: { email: 'welkom@voorbeeld.nl', name: 'Wil Kom' } })).jsonBody;
  assert.ok(r.tempPassword); assert.equal(r.welcomeSent, true);
  assert.equal(sent.length, 1); assert.equal(sent[0].to, 'welkom@voorbeeld.nl'); assert.match(sent[0].subject, /Welkom/);
  assert.ok(!sent[0].text.includes(r.tempPassword));   // nooit een wachtwoord in de mail
  const token = tokenOf(sent[0]);
  const check = (t, now) => h.checkLink({ repo, body: { token: t }, now }).then((x) => x.jsonBody);
  assert.deepEqual(await check(token, at(60)), { state: 'geldig', kind: 'invite' });
  assert.deepEqual(await check('onzin', at(60)), { state: 'onbekend' });
  // na 7 dagen verlopen
  const later = at(7 * 24 * 60 + 1);
  assert.deepEqual(await check(token, later), { state: 'verlopen', kind: 'invite' });
  await assert.rejects(h.resetPassword({ repo, body: { token, password: 'Zonnige-Herfstdag-1977' }, now: later }), (x) => x.extra.code === 'link_expired');
  // vernieuwen: alleen met het goede e-mailadres
  const renew = (t, email, now = later) => h.renewLink({ repo, env: mailEnv, body: { token: t, email }, now, sendMailImpl });
  await assert.rejects(renew(token, 'iemand-anders@voorbeeld.nl'), (x) => x.status === 400 && /hoort niet/.test(x.message));
  assert.equal(sent.length, 1);
  assert.equal((await renew(token, ' Welkom@Voorbeeld.nl ')).status, 200);
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /Welkom/);
  const token2 = tokenOf(sent[1]);
  assert.deepEqual(await check(token, later), { state: 'onbekend' });   // de oude link werkt niet meer
  await assert.rejects(renew(token2, 'welkom@voorbeeld.nl', at(7 * 24 * 60 + 2)), (x) => x.status === 429);   // niet meteen nog een mail
  // de nieuwe link werkt: wachtwoord kiezen, daarna niet meer verplicht wijzigen
  assert.equal((await h.resetPassword({ repo, body: { token: token2, password: 'Zonnige-Herfstdag-1977' }, now: at(7 * 24 * 60 + 5) })).status, 200);
  assert.equal((await repo.getAccount('welkom@voorbeeld.nl')).mustChange, false);
  await assert.rejects(renew(token2, 'welkom@voorbeeld.nl', at(8 * 24 * 60)), (x) => x.status === 400);
  // bestaand account in een andere organisatie: geen welkomstmail
  await repo.deleteMembership('main', 'welkom@voorbeeld.nl');
  const again = (await call(h.createAccount, { env: mailEnv, now: at(9 * 24 * 60), sendMailImpl, body: { email: 'welkom@voorbeeld.nl' } })).jsonBody;
  assert.equal(again.welcomeSent, false); assert.equal(sent.length, 2);
  // wie het tijdelijke wachtwoord wijzigt, heeft de link niet meer nodig
  const r3 = (await call(h.createAccount, { env: mailEnv, now: at(10 * 24 * 60), sendMailImpl, body: { email: 'welkom3@voorbeeld.nl' } })).jsonBody;
  const token3 = tokenOf(sent[2]);
  const sess = await h.login({ repo, body: { email: 'welkom3@voorbeeld.nl', password: r3.tempPassword } });
  const u = await authorizeSession(hdr(cookieOf(sess)), 'GET', repo, new Date(), env);
  await h.changePassword({ user: u, repo, body: { current: r3.tempPassword, next: 'Blauwe-Fiets-Rijdt-88' } });
  assert.deepEqual(await check(token3, at(10 * 24 * 60 + 1)), { state: 'onbekend' });
  // platformbeheer: nieuwe lokale beheerder krijgt ook een welkomstmail, met de naam van de organisatie
  const org = (await call(admin.createOrganisation, { env: mailEnv, sendMailImpl, now: at(11 * 24 * 60), body: { name: 'Welkomorg', managerEmail: 'welkom-beh@voorbeeld.nl', login: 'lokaal' } })).jsonBody;
  assert.equal(org.manager.welcomeSent, true);
  assert.ok(sent[3].text.includes('Welkomorg'));
});

test('mail via Azure Communication Services: ondertekend verzoek met afzender, ontvanger en inhoud', async () => {
  const mail = require('../src/mail');
  const key = Buffer.from('sleutel').toString('base64');
  const menv = { ACS_CONNECTION: `endpoint=https://gu.communication.azure.com/;accesskey=${key}`, MAIL_FROM: 'noreply@voorbeeld.nl' };
  assert.equal(mail.mailAvailable({}), false);
  assert.equal(mail.mailAvailable(menv), true);
  let req;
  const fake = async (url, init) => { req = { url, init }; return new Response('', { status: 202 }); };
  const now = new Date('2027-05-01T10:00:00Z');
  await mail.sendMail({ to: 'iemand@voorbeeld.nl', subject: 'Onderwerp', text: 'tekst', html: '<p>tekst</p>' }, { env: menv, fetchImpl: fake, now });
  assert.equal(req.url, 'https://gu.communication.azure.com/emails:send?api-version=2023-03-31');
  const body = JSON.parse(req.init.body);
  assert.deepEqual([body.senderAddress, body.recipients.to[0].address, body.content.subject], ['noreply@voorbeeld.nl', 'iemand@voorbeeld.nl', 'Onderwerp']);
  // handtekening zelf narekenen
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha256').update(req.init.body).digest('base64');
  const sig = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(`POST\n/emails:send?api-version=2023-03-31\n${now.toUTCString()};gu.communication.azure.com;${hash}`).digest('base64');
  assert.equal(req.init.headers['x-ms-content-sha256'], hash);
  assert.equal(req.init.headers.authorization, `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${sig}`);
  await assert.rejects(mail.sendMail({ to: 'x@voorbeeld.nl', subject: 's', text: 't', html: 'h' }, { env: menv, fetchImpl: async () => new Response('', { status: 401 }) }), /401/);
});
