const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const h = require('../src/handlers');
const portabase = require('../src/portabase');

// Uitbetalingen uit Portabase (Financieel plus), tegen een echte Azurite (Table en Blob) en een nagebootste Portabase met verzonnen gegevens.
const PORT = 10128, BLOB_PORT = 10129;
const CONN = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;TableEndpoint=http://127.0.0.1:${PORT}/devstoreaccount1;BlobEndpoint=http://127.0.0.1:${BLOB_PORT}/devstoreaccount1;`;
let azurite, azuriteBlob, dir, base;
const waitForPort = (port) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 20000;
  (function try_() {
    const s = net.connect(port, '127.0.0.1').once('connect', () => { s.destroy(); resolve(); })
      .once('error', () => { s.destroy(); Date.now() > deadline ? reject(new Error('Azurite start niet')) : setTimeout(try_, 200); });
  })();
});
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-pp-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', String(PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  azuriteBlob = spawn(process.execPath, [require.resolve('azurite/dist/src/blob/main.js'), '--silent', '--location', dir, '--blobPort', String(BLOB_PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(PORT); await waitForPort(BLOB_PORT);
  base = createRepo(CONN);
});
test.after(() => { azurite.kill(); azuriteBlob.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });

const ORIGIN = 'https://bureau-test.opvanguren.nl';
// Een rij zoals op /financieel/uitbetalingen (ingekort, met dezelfde kolommen en klassen).
const row = (nr, desc, amount, status, inv, invDate, paid, dl) => `<tr>
  <td> ${nr} <br><span class="hidden-md hidden-lg"><small class="text-warning">${desc}</small></span></td>
  <td class="hidden-xxs hidden-xs hidden-sm"> ${desc}</td>
  <td class="right">&euro; ${amount}<span class="hidden"><br>(${status.toLowerCase()})</span></td>
  <td class="hidden-xxs"> ${status}</td>
  <td class="hidden-xs hidden-xxs"><span class="btn btn-xs btn-success invoice-info">${inv}</span>
    <div class="extended-info" style="display: none;">Status: ${status}<br>Fact.datum:  ${invDate}<br>${paid ? `Betaald:  ${paid}<br>` : ''}</div></td>
  <td class="right">${dl ? `<a class="" href="${ORIGIN}/menu/overzicht/download?t=payment&amp;id=${dl}"><span class="fa fa-download"></span></a>` : ''}</td></tr>`;
const page = (rows, n, last) => `<table class="table"><thead><tr><th>Betalingsnummer</th></tr></thead><tbody>${rows.join('')}</tbody>
  <tbody><tr><td><select name="perPage"><option value="10">10</option></select></td><td><ul class="pagination">
  ${Array.from({ length: last }, (_, i) => (i + 1 === n ? `<li class="active"><span>${n}</span></li>` : `<li><a href="${ORIGIN}/financieel/uitbetalingen?page=${i + 1}">${i + 1}</a></li>`)).join('')}</ul></td></tr></tbody></table>`;

test('uitbetalingen lezen: nummer, maand, naam, bedrag, status, factuur en download', () => {
  const r = portabase.parsePayouts(page([row('B27.00012', 'feb 2027/APPELBOOM', '1.266,40', 'Betaald', '2027.00010', '4 mrt 2027', '5 mrt 2027', 501),
    row('B27.00011', 'feb 2027/DE VRIES-KLAAS', '75,25', 'Openstaand', '2027.00009', '4 mrt 2027', '', null)], 1, 3));
  assert.equal(r.lastPage, 3);
  assert.deepEqual(r.payouts[0], { number: 'B27.00012', description: 'feb 2027/APPELBOOM', month: '2027-02', name: 'APPELBOOM', amount: 1266.4, status: 'Betaald',
    invoice: '2027.00010', invoiceDate: '2027-03-04', paidDate: '2027-03-05', downloadId: '501' });
  assert.equal(r.payouts[1].name, 'DE VRIES-KLAAS');
  assert.equal(r.payouts[1].paidDate, null);
  assert.equal(r.payouts[1].downloadId, null);
  assert.deepEqual(portabase.parsePayouts('<p>geen tabel</p>'), { payouts: [], lastPage: 1 });
});

test('ophalen: alle pagina\'s, pdf\'s bij Documenten, daarna alleen nieuwe; alleen met de module en het recht', async () => {
  const org = 'ppa', agencyId = 'a1b2c3d4e5f6';
  const user = { email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules: ['financieel', 'documenten'] };
  const repo = base.forInstance(org);
  const env = { TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  await base.saveAgency({ id: agencyId, name: 'Bureau Test', active: true, types: ['gastouder'], hoursSystem: 'portabase', hoursUrl: ORIGIN });
  await repo.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user, repo, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  // 3 pagina's: 25 uitbetalingen, B27.00025 (nieuwste) tot en met B27.00001
  let list = Array.from({ length: 25 }, (_, i) => 25 - i).map((n) => ({ n, nr: `B27.${String(n).padStart(5, '0')}`, desc: `jan 2027/FAMILIE${n}`, amount: `${100 + n},00`, dl: 600 + n }));
  const pageOf = (p) => { const per = 10, last = Math.ceil(list.length / per); return page(list.slice((p - 1) * per, p * per).map((x) => row(x.nr, x.desc, x.amount, 'Betaald', `2027.${x.n}`, '4 feb 2027', '5 feb 2027', x.dl)), p, last); };
  const seen = [];
  let broken = false;
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    seen.push(`${u.pathname}${u.search}`);
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    if (u.pathname === '/financieel/uitbetalingen') return resp(200, pageOf(Number(u.searchParams.get('page') || 1)));
    if (u.pathname === '/menu/overzicht/download' && u.searchParams.get('t') === 'payment') {
      if (u.searchParams.get('id') === '603') return resp(200, '<html>geen pdf</html>', { 'content-type': 'text/html' });
      if (broken) return resp(302, '', { location: `${u.origin}/login` });
      return resp(200, `%PDF-1.4 uitbetaling ${u.searchParams.get('id')}`, { 'content-type': 'application/pdf' });
    }
    return resp(404, '');
  };
  const imp = (extra = {}) => h.importPayouts({ user, repo, env, body: { agencyId }, fetchImpl: fake, ...extra });
  await assert.rejects(imp({ user: { ...user, modules: ['documenten'] } }), (e) => e.status === 403);
  await assert.rejects(imp({ user: { ...user, role: 'gebruiker' } }), (e) => e.status === 403);
  await assert.rejects(imp({ body: { agencyId: 'onbekend123' } }), (e) => e.status === 400);

  // Eerste keer met weinig tijd: stopt halverwege en gaat de volgende keer verder.
  let r = (await imp({ budgetMs: -1 })).jsonBody;
  assert.equal(r.partial, true); assert.equal(r.complete, false); assert.equal(r.total, 0);
  r = (await imp()).jsonBody;
  assert.deepEqual({ added: r.added, total: r.total, complete: r.complete, files: r.files, filesLeft: r.filesLeft }, { added: 25, total: 25, complete: true, files: 15, filesLeft: 10 });
  assert.deepEqual(seen.filter((x) => x.startsWith('/financieel')), ['/financieel/uitbetalingen?page=1', '/financieel/uitbetalingen?page=2', '/financieel/uitbetalingen?page=3']);
  const docs = await repo.listDocuments();
  assert.equal(docs.length, 15);
  const d25 = docs.find((d) => d.fileName === 'uitbetaling-B27.00025.pdf');
  assert.equal(d25.category, 'uitbetaling');
  assert.equal(d25.period, '2027-01');
  assert.equal(d25.title, 'Uitbetaling B27.00025 jan 2027/FAMILIE25');
  assert.equal((await repo.getDocumentFile(d25.id)).toString(), '%PDF-1.4 uitbetaling 625');
  const payouts = (await h.listPayouts({ user, repo })).jsonBody;
  assert.equal(payouts.payouts.length, 25);
  assert.equal(payouts.sync[agencyId].complete, true);
  const p25 = payouts.payouts.find((p) => p.number === 'B27.00025');
  assert.deepEqual([p25.month, p25.name, p25.amount, p25.docId], ['2027-01', 'FAMILIE25', 125, d25.id]);

  // Tweede keer: één nieuwe uitbetaling; gelezen tot de eerste pagina zonder iets nieuws. De rest van de pdf's komt nu, de 'pdf' die geen pdf is niet.
  list = [{ n: 26, nr: 'B27.00026', desc: 'feb 2027/FAMILIE26', amount: '99,99', dl: 626 }, ...list];
  seen.length = 0;
  r = (await imp()).jsonBody;
  assert.deepEqual({ added: r.added, updated: r.updated, total: r.total, files: r.files, filesLeft: r.filesLeft }, { added: 1, updated: 0, total: 26, files: 10, filesLeft: 0 });
  assert.deepEqual(seen.filter((x) => x.startsWith('/financieel')), ['/financieel/uitbetalingen?page=1', '/financieel/uitbetalingen?page=2']);
  assert.equal((await repo.listDocuments()).length, 25);   // 26 min de 'pdf' die html was (603)
  assert.equal((await h.listPayouts({ user, repo })).jsonBody.payouts.find((p) => p.number === 'B27.00003').docId, 'geen');

  // Een verwijderd document komt niet terug; een gewijzigde status wordt bijgewerkt.
  await repo.deleteDocument(d25.id);
  list[0].amount = '100,00';
  r = (await imp()).jsonBody;
  assert.deepEqual({ added: r.added, updated: r.updated, files: r.files }, { added: 0, updated: 1, files: 0 });
  assert.equal((await h.listPayouts({ user, repo })).jsonBody.payouts.find((p) => p.number === 'B27.00026').amount, 100);

  // Zonder de module Documenten: wel de lijst, geen pdf's.
  const repo2 = base.forInstance('ppb'), user2 = { ...user, email: 'beh@ppb.nl', instanceId: 'ppb', modules: ['financieel'] };
  await repo2.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user: user2, repo: repo2, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  r = (await h.importPayouts({ user: user2, repo: repo2, env, body: { agencyId }, fetchImpl: fake })).jsonBody;
  assert.deepEqual([r.added, r.files, (await repo2.listDocuments()).length], [26, 0, 0]);
  assert.equal((await repo.listPayouts()).length, 26);   // eigen administratie, niet gemengd
});
