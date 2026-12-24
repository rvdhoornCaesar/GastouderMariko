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
  assert.deepEqual(portabase.parsePayouts('<p>geen tabel</p>'), { payouts: [], lastPage: 1, unread: 0 });
  // Paginering met &amp; in de link, en een regel zonder herkenbaar betalingsnummer.
  const odd = portabase.parsePayouts(`${page([row('2027-12', 'feb 2027/APPELBOOM', '1,00', 'Betaald', '2027.1', '4 mrt 2027', '', 1)], 1, 1)}<a href="/financieel/uitbetalingen?perPage=10&amp;page=4">4</a>`);
  assert.deepEqual([odd.payouts.length, odd.lastPage, odd.unread], [0, 4, 1]);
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
  let broken = false, notPdf = true;
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    seen.push(`${u.pathname}${u.search}`);
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    if (u.pathname === '/financieel/uitbetalingen') return resp(200, pageOf(Number(u.searchParams.get('page') || 1)));
    if (u.pathname === '/menu/overzicht/download' && u.searchParams.get('t') === 'payment') {
      if (u.searchParams.get('id') === '603' && notPdf) return resp(200, '<html>geen pdf</html>', { 'content-type': 'text/html' });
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
  assert.equal((await h.listPayouts({ user, repo })).jsonBody.payouts.find((p) => p.number === 'B27.00003').docId, null);
  assert.deepEqual(r.failed.map((f) => f.title), ['Uitbetaling B27.00003']);

  // Opgeslagen door een oudere versie: 'geen' en te vroeg 'complete'. Met de knop: alle pagina's opnieuw en de pdf alsnog.
  const p3 = (await repo.listPayouts()).find((p) => p.number === 'B27.00003');
  await repo.savePayouts([{ ...p3, docId: 'geen', fileError: undefined, fileTries: undefined }]);
  await repo.setPayoutSync(agencyId, { complete: true, nextPage: 1, at: '2027-01-01T00:00:00Z', filesLeft: 0 });
  notPdf = false; seen.length = 0;
  r = (await imp()).jsonBody;
  assert.deepEqual([r.added, r.files, r.failed.length], [0, 1, 0]);
  assert.equal(seen.filter((x) => x.startsWith('/financieel')).length, 3);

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

// Downloads (/downloads), verzonnen, in de vorm van de pagina: jaaroverzichten, kwalificaties en twee lijsten met /downloads/<nr>.
const downloadsPage = (o = {}) => `<h3>Mijn downloads</h3>
  <div id="downloads-overviews" class="tab-pane active"><table class="table"><tr><th>Jaar</th><th>Opties</th></tr>
    <tr><td>Jaaroverzicht 2026</td><td class="right"><a class="btn" href="${ORIGIN}/downloads/jaaroverzicht/regulier/2026" title="uitleg &lt;u&gt;geleverd&lt;/u&gt;">factuurstelsel</a>
      <a class="btn" href="${ORIGIN}/downloads/jaaroverzicht/fiscaal/2026">kasstelsel</a></td></tr></table></div>
  <div id="downloads-qualifications" class="tab-pane"><table class="data-table table"><caption>Kwalificaties</caption>
    <thead><tr><th>Omschrijving</th><th>Afgiftedatum</th><th>Geldig tot</th><th>Opties</th></tr></thead><tbody>
    <tr><td>EHBO-certificaat</td><td>1 sep 2026</td><td>${o.ehbo || '1 okt 2028'}</td><td><a href="${ORIGIN}/downloads/kwalificatie/901" class="btn" title="EHBO gastouder.pdf">EHBO gastouder.pdf</a></td></tr>
    <tr><td>Risico Inventarisatie &amp; Evaluatie <br>Voorbeeldstraat 1, Voorbeeld</td><td>2 mei 2026</td><td>2 mei 2027</td><td><a href="${ORIGIN}/downloads/kwalificatie/902" class="btn" title="RIE 2026.pdf">RIE...pdf</a></td></tr>
    <tr><td>Diploma</td><td>3 feb 2006</td><td></td><td><a href="${ORIGIN}/downloads/kwalificatie/903" class="btn" title="Diploma.pdf">Diploma.pdf</a></td></tr>
    </tbody></table></div>
  <div class="dt-caption h3">Algemeen</div><table class="data-table table"><thead><tr><th>Omschrijving</th><th>Laatste wijziging</th><th>Opties</th></tr></thead><tbody>
    <tr><td> Algemene voorwaarden 2026 <br><small class="grey">Algemene voorwaarden</small></td><td>${o.av || '22 okt 2026'}</td><td><a href="${ORIGIN}/downloads/41" class="btn">download</a></td></tr>
    <tr><td> Privacybeleid </td><td>14 mei 2018</td><td><a href="${ORIGIN}/downloads/15" class="btn">download</a></td></tr></tbody></table>
  <table class="data-table table"><caption>Formulieren</caption><thead><tr><th>Omschrijving</th><th>Laatste wijziging</th><th>Opties</th></tr></thead><tbody>
    <tr><td> Toestemmingsformulier medicijnen <br><small>formulier</small></td><td>26 feb 2026</td><td><a href="${ORIGIN}/downloads/32" class="btn">download</a></td></tr>
    <tr><td> Formulier in Word </td><td>26 feb 2026</td><td><a href="${ORIGIN}/downloads/33" class="btn">download</a></td></tr></tbody></table>`;

test('downloads lezen: soort, datums en sleutels', () => {
  const r = portabase.parseDownloads(downloadsPage());
  assert.deepEqual(r.map((x) => [x.kind, x.key, x.title]), [
    ['jaaroverzicht', 'jaaroverzicht:regulier:2026', 'Jaaroverzicht 2026 (factuurstelsel)'], ['jaaroverzicht', 'jaaroverzicht:fiscaal:2026', 'Jaaroverzicht 2026 (kasstelsel)'],
    ['kwalificatie', 'kwalificatie:901', 'EHBO-certificaat'], ['kwalificatie', 'kwalificatie:902', 'Risico Inventarisatie & Evaluatie Voorbeeldstraat 1, Voorbeeld'], ['kwalificatie', 'kwalificatie:903', 'Diploma'],
    ['algemeen', 'download:41', 'Algemene voorwaarden 2026'], ['algemeen', 'download:15', 'Privacybeleid'],
    ['formulier', 'download:32', 'Toestemmingsformulier medicijnen'], ['formulier', 'download:33', 'Formulier in Word']]);
  const ehbo = r[2];
  assert.deepEqual([ehbo.issued, ehbo.expires, ehbo.fileName], ['2026-09-01', '2028-10-01', 'EHBO gastouder.pdf']);
  assert.equal(r[4].expires, null);
  assert.deepEqual([r[5].changed, r[5].note], ['2026-10-22', 'Algemene voorwaarden']);
  assert.equal(portabase.fileNameOf(`attachment; filename="a.pdf"; filename*=UTF-8''Jaaroverzicht%202026.pdf`), 'Jaaroverzicht 2026.pdf');
  assert.equal(portabase.fileNameOf('attachment; filename=b.docx'), 'b.docx');
});

test('downloads ophalen naar Documenten: mappen, vervaldatum, nieuwe versies, niets dubbel', async () => {
  const org = 'pdla', agencyId = 'b1b2c3d4e5f6';
  const user = { email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules: ['documenten'] };
  const repo = base.forInstance(org);
  const env = { TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  await base.saveAgency({ id: agencyId, name: 'Bureau Twee', active: true, types: ['gastouder'], hoursSystem: 'portabase', hoursUrl: ORIGIN });
  await repo.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user, repo, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  let opts = {};
  const got = [];
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    if (u.pathname === '/downloads') return resp(200, downloadsPage(opts));
    got.push(u.pathname);
    if (u.pathname === '/downloads/jaaroverzicht/regulier/2026') return resp(200, '<html>nog niet beschikbaar</html>', { 'content-type': 'text/html' });
    if (u.pathname === '/downloads/33') return resp(200, Buffer.from([0x50, 0x4b, 3, 4, 1, 2]), { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="Formulier.docx"' });
    if (/^\/downloads\//.test(u.pathname)) return resp(200, `%PDF-1.4 ${u.pathname}`, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${u.pathname.split('/').pop()}.pdf"` });
    return resp(404, '');
  };
  const imp = (extra = {}) => h.importDownloads({ user, repo, env, body: { agencyId }, fetchImpl: fake, ...extra });
  await assert.rejects(imp({ user: { ...user, modules: ['financieel'] } }), (e) => e.status === 403);
  await assert.rejects(imp({ user: { ...user, role: 'gebruiker' } }), (e) => e.status === 403);

  let r = (await imp()).jsonBody;
  assert.deepEqual(r, { found: 9, site: 'bureau-test.opvanguren.nl', kinds: { jaaroverzicht: 2, kwalificatie: 3, algemeen: 2, formulier: 2 }, morePages: false, added: 8, updated: 0, notFile: 1, left: 0, failed: [{ title: 'Jaaroverzicht 2026 (factuurstelsel)', message: 'geen bestand maar een webpagina' }] });
  const docs = await repo.listDocuments();
  const by = (t) => docs.find((d) => d.title === t);
  assert.deepEqual([by('Jaaroverzicht 2026 (kasstelsel)').category, by('Jaaroverzicht 2026 (kasstelsel)').period], ['jaaroverzicht', '2026-12']);
  assert.deepEqual([by('EHBO-certificaat').category, by('EHBO-certificaat').expires, by('EHBO-certificaat').fileName], ['ehbo', '2028-10-01', '901.pdf']);
  assert.equal(by('Risico Inventarisatie & Evaluatie Voorbeeldstraat 1, Voorbeeld').category, 'ri');
  assert.deepEqual([by('Diploma').category, by('Diploma').expires], ['kwalificatie', null]);
  assert.equal(by('Algemene voorwaarden 2026').category, 'bureau');
  assert.match(by('Algemene voorwaarden 2026').note, /^Algemene voorwaarden Uit Portabase \(Bureau Twee\)\.$/);
  assert.deepEqual([by('Formulier in Word').category, by('Formulier in Word').fileName, by('Formulier in Word').contentType], ['formulier', 'Formulier.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
  assert.equal((await repo.getDocumentFile(by('Privacybeleid').id)).toString(), '%PDF-1.4 /downloads/15');

  // Tweede keer: niets nieuw, alleen wat geen bestand was opnieuw geprobeerd (automatisch na 3 keer niet meer); een verwijderd document komt niet terug.
  await repo.deleteDocument(by('Privacybeleid').id);
  got.length = 0;
  r = (await imp()).jsonBody;
  assert.deepEqual([r.added, r.updated, r.notFile, got], [0, 0, 1, ['/downloads/jaaroverzicht/regulier/2026']]);
  got.length = 0;

  // Nieuwe versie van de algemene voorwaarden en een verlengd EHBO-certificaat.
  opts = { av: '1 dec 2026', ehbo: '1 okt 2029' };
  r = (await imp()).jsonBody;
  assert.deepEqual([r.added, r.updated, got], [1, 1, ['/downloads/41', '/downloads/jaaroverzicht/regulier/2026']]);
  const after = await repo.listDocuments();
  assert.equal(after.filter((d) => d.title === 'Algemene voorwaarden 2026').length, 2);
  assert.equal(after.find((d) => d.title === 'EHBO-certificaat').expires, '2029-10-01');

  // Te weinig tijd: niets gedownload, de volgende keer verder.
  const repo2 = base.forInstance('pdlb'), user2 = { ...user, email: 'beh@pdlb.nl', instanceId: 'pdlb' };
  await repo2.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user: user2, repo: repo2, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  r = (await h.importDownloads({ user: user2, repo: repo2, env, body: { agencyId }, fetchImpl: fake, budgetMs: -1 })).jsonBody;
  assert.deepEqual([r.added, r.left], [0, 9]);
  r = (await h.importDownloads({ user: user2, repo: repo2, env, body: { agencyId }, fetchImpl: fake })).jsonBody;
  assert.deepEqual([r.added, r.left], [8, 0]);
});

test('automatisch controleren: hoogstens eens per 6 uur, nieuwe documenten gemarkeerd tot ze gezien zijn', async () => {
  const d = require('../src/documents');
  const org = 'pdlc', agencyId = 'c1b2c3d4e5f6';
  const user = { email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules: ['documenten'] };
  const repo = base.forInstance(org);
  const env = { TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  await base.saveAgency({ id: agencyId, name: 'Bureau Drie', active: true, types: ['gastouder'], hoursSystem: 'portabase', hoursUrl: ORIGIN });
  await repo.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user, repo, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  let logins = 0, opts = {};
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.pathname === '/login' && method === 'GET') { logins++; return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>'); }
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    if (u.pathname === '/downloads') return resp(200, downloadsPage(opts));
    return resp(200, `%PDF-1.4 ${u.pathname}`, { 'content-type': 'application/pdf' });
  };
  const t0 = new Date('2026-12-14T08:00:00Z');
  const imp = (now, auto = true) => h.importDownloads({ user, repo, env, body: { agencyId, auto }, fetchImpl: fake, now });
  assert.equal((await imp(t0, false)).jsonBody.added, 9);   // met de hand: niet als nieuw gemarkeerd
  assert.equal((await repo.listDocuments()).filter((x) => x.unseen).length, 0);
  assert.deepEqual((await imp(new Date('2026-12-14T13:00:00Z'))).jsonBody, { skipped: true });   // binnen 6 uur: niet eens inloggen
  assert.equal(logins, 1);
  opts = { av: '1 dec 2026' };
  const r = (await imp(new Date('2026-12-14T15:00:00Z'))).jsonBody;
  assert.equal(r.added, 1);
  const list = (await d.listDocuments({ user, repo })).jsonBody.documents;
  const fresh = list.filter((x) => x.unseen);
  assert.deepEqual(fresh.map((x) => x.title), ['Algemene voorwaarden 2026']);
  await assert.rejects(d.markDocumentsSeen({ user: { ...user, modules: [] }, repo, body: { all: true } }), { status: 403 });
  await d.markDocumentsSeen({ user: { ...user, role: 'gebruiker' }, repo, body: { ids: [fresh[0].id] } });
  assert.equal((await repo.listDocuments()).filter((x) => x.unseen).length, 0);
});

test('downloads: doorverwijzing gevolgd (ander adres zonder cookies), mislukte downloads gemeld en opnieuw geprobeerd', async () => {
  const org = 'pdld', agencyId = 'd1b2c3d4e5f6';
  const user = { email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules: ['documenten'] };
  const repo = base.forInstance(org);
  const env = { TOTP_KEY: 'testsleutel-testsleutel-testsleutel-1234' };
  await base.saveAgency({ id: agencyId, name: 'Bureau Vier', active: true, types: ['gastouder'], hoursSystem: 'portabase', hoursUrl: ORIGIN });
  await repo.setAgencyLinks([{ agencyId, from: null, to: null }]);
  await h.putHoursLogin({ user, repo, env, body: { agencyId, username: 'gastouder', password: 'pw' } });
  let slow = true;
  const cookiesTo = [];
  const fake = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    const resp = (status, body, headers = {}) => new Response(body, { status, headers: new Headers({ 'set-cookie': '__Host-portabase_session=s1; path=/', ...headers }) });
    if (u.origin === 'https://opslag.voorbeeld.nl') { cookiesTo.push((init.headers || {}).cookie || ''); return new Response(`%PDF-1.4 ${u.pathname}`, { status: 200, headers: { 'content-type': 'application/pdf' } }); }
    if (u.pathname === '/login' && method === 'GET') return resp(200, '<form name="login"><input type="hidden" name="_token" value="t1"><input name="password"></form>');
    if (u.pathname === '/login') return resp(302, '', { location: `${u.origin}/start` });
    if (u.pathname === '/start') return resp(200, 'Welkom');
    if (u.pathname === '/downloads') return resp(200, downloadsPage());
    if (u.pathname === '/downloads/jaaroverzicht/fiscaal/2026') return resp(302, '', { location: 'https://opslag.voorbeeld.nl/bestanden/jo-2026.pdf?sig=x' });
    if (u.pathname === '/downloads/jaaroverzicht/regulier/2026') {
      if (slow) { await new Promise((res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))); }
      return resp(200, '%PDF-1.4 regulier', { 'content-type': 'application/pdf' });
    }
    if (u.pathname === '/downloads/15') return resp(302, '', { location: `${ORIGIN}/login` });
    return resp(200, `%PDF-1.4 ${u.pathname}`, { 'content-type': 'application/pdf' });
  };
  const imp = (auto = false) => h.importDownloads({ user, repo, env, body: { agencyId, auto }, fetchImpl: fake, budgetMs: 2500 });
  // 1e keer: het trage jaaroverzicht staat vooraan en gebruikt de tijd op; het wordt gemeld, de rest volgt.
  let r = (await imp()).jsonBody;
  assert.deepEqual([r.added, r.left, r.failed.map((f) => f.title)], [0, 8, ['Jaaroverzicht 2026 (factuurstelsel)']]);
  assert.match(r.failed[0].message, /te lang/);
  // 2e keer: het mislukte item achteraan, dus eerst de rest.
  r = (await imp()).jsonBody;
  assert.equal(r.added, 7);
  assert.deepEqual(r.failed.map((f) => f.title), ['Privacybeleid', 'Jaaroverzicht 2026 (factuurstelsel)']);
  assert.match(r.failed[0].message, /sessie .* verlopen/);
  assert.equal(r.left, 0);
  assert.deepEqual(cookiesTo, ['']);   // geen sessiecookie naar het andere adres
  const jo = (await repo.listDocuments()).find((d) => d.title === 'Jaaroverzicht 2026 (kasstelsel)');
  assert.equal((await repo.getDocumentFile(jo.id)).toString(), '%PDF-1.4 /bestanden/jo-2026.pdf');
  // Met de hand opnieuw: nu lukt het jaaroverzicht wel.
  slow = false;
  r = (await imp()).jsonBody;
  assert.deepEqual([r.added, r.failed.map((f) => f.title)], [1, ['Privacybeleid']]);
  // Automatisch na 3 mislukte keren niet meer proberen, wel melden.
  await imp();
  const st = await repo.getDownloadSync(agencyId);
  assert.equal(st.items['download:15'].tries, 3);
  await repo.setDownloadSync(agencyId, { ...st, at: '2026-01-01T00:00:00Z' });
  let tried = false;
  const r2 = (await h.importDownloads({ user, repo, env, body: { agencyId, auto: true }, fetchImpl: async (url, init) => { if (new URL(url).pathname === '/downloads/15') tried = true; return fake(url, init); }, budgetMs: 2500 })).jsonBody;
  assert.equal(tried, false);
  assert.deepEqual(r2.failed.map((f) => f.title), ['Privacybeleid']);
});
