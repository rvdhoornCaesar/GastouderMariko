const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const d = require('../src/documents');
const h = require('../src/handlers');

// Module Documenten, tegen een echte Azurite (Table én Blob).
const PORT = 10124, BLOB_PORT = 10125;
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-doc-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', String(PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  azuriteBlob = spawn(process.execPath, [require.resolve('azurite/dist/src/blob/main.js'), '--silent', '--location', dir, '--blobPort', String(BLOB_PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(PORT); await waitForPort(BLOB_PORT);
  base = createRepo(CONN);
});
test.after(() => { azurite.kill(); azuriteBlob.kill('SIGKILL'); /* sluit anders niet af zolang de SDK nog verbindingen openhoudt */ fs.rmSync(dir, { recursive: true, force: true }); });

const beheerder = (org, modules = ['documenten']) => ({ email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules });
const gebruiker = (org, modules = ['documenten']) => ({ email: `geb@${org}.nl`, kind: 'local', role: 'gebruiker', instanceId: org, modules });
const run = (fn, user, extra = {}) => fn({ user, repo: base.forInstance(user.instanceId), env: {}, params: {}, query: {}, ...extra });
const PDF = Buffer.from('%PDF-1.4\n% test\n');
const up = (user, extra = {}) => run(d.uploadDocument, user, { body: { title: 'Risico-inventarisatie 2026', category: 'ri', fileName: 'RI getekend.pdf', file: PDF.toString('base64'), ...extra } });

test('uploaden, lijst, downloaden, wijzigen en verwijderen; alleen met de module en het juiste recht', async () => {
  const u = beheerder('doca');
  // module uit: 403, ook voor de beheerder
  await assert.rejects(run(d.listDocuments, beheerder('doca', [])), (e) => e.status === 403 && e.extra.code === 'module_off');
  await assert.rejects(up(beheerder('doca', [])), { status: 403 });
  // een gebruiker mag kijken maar niet uploaden
  await assert.rejects(up(gebruiker('doca')), { status: 403 });
  const doc = (await up(u, { expires: '2027-06-30', note: 'getekend door het bureau' })).jsonBody;
  assert.deepEqual([doc.title, doc.category, doc.fileName, doc.contentType, doc.size, doc.expires, doc.by], ['Risico-inventarisatie 2026', 'ri', 'RI getekend.pdf', 'application/pdf', PDF.length, '2027-06-30', 'beh@doca.nl']);
  const list = (await run(d.listDocuments, gebruiker('doca'))).jsonBody;
  assert.deepEqual(list.documents.map((x) => x.id), [doc.id]);
  assert.ok(list.categories.includes('vluchtplan') && list.categories.includes('betaalbewijs'));
  // downloaden: het bestand, als bijlage, met een vast type
  const dl = await run(d.downloadDocument, gebruiker('doca'), { params: { id: doc.id } });
  assert.deepEqual(dl.body, PDF);
  assert.equal(dl.headers['content-type'], 'application/pdf');
  assert.match(dl.headers['content-disposition'], /^attachment; filename="RI getekend.pdf"/);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  // wijzigen: gegevens, niet het bestand; een kind moet bestaan
  const kid = (await run(h.createChild, u, { body: { firstName: 'Docje', contracts: [{ start: '2026-01-01', end: '2026-12-31' }] } })).jsonBody;
  await assert.rejects(run(d.updateDocument, u, { params: { id: doc.id }, body: { title: 'x', category: 'betaalbewijs', childId: 'bestaatniet1' } }), { status: 400 });
  const upd = (await run(d.updateDocument, u, { params: { id: doc.id }, body: { title: 'Betaalbewijs november', category: 'betaalbewijs', childId: kid.id } })).jsonBody;
  assert.deepEqual([upd.title, upd.category, upd.childId, upd.expires, upd.fileName], ['Betaalbewijs november', 'betaalbewijs', kid.id, null, 'RI getekend.pdf']);
  await assert.rejects(run(d.updateDocument, gebruiker('doca'), { params: { id: doc.id }, body: { title: 'x', category: 'ri' } }), { status: 403 });
  // verwijderen: gegevens én bestand weg; nog een keer kan ook
  await assert.rejects(run(d.deleteDocument, gebruiker('doca'), { params: { id: doc.id } }), { status: 403 });
  assert.equal((await run(d.deleteDocument, u, { params: { id: doc.id } })).status, 204);
  assert.equal((await run(d.deleteDocument, u, { params: { id: doc.id } })).status, 204);
  assert.deepEqual((await run(d.listDocuments, u)).jsonBody.documents, []);
  assert.equal(await base.forInstance('doca').getDocumentFile(doc.id), null);
  await assert.rejects(run(d.downloadDocument, u, { params: { id: doc.id } }), { status: 404 });
  await assert.rejects(run(d.downloadDocument, u, { params: { id: '../x' } }), { status: 404 });
});

test('invoer controleren: soort, titel, soort bestand, inhoud en grootte', async () => {
  const u = beheerder('docb');
  await assert.rejects(up(u, { category: 'iets' }), { status: 400 });
  await assert.rejects(up(u, { title: '  ' }), { status: 400 });
  await assert.rejects(up(u, { fileName: 'script.html' }), (e) => e.status === 400 && /soort bestand/.test(e.message));
  await assert.rejects(up(u, { fileName: 'geen-pdf.pdf', file: Buffer.from('<html>').toString('base64') }), (e) => e.status === 400 && /echt \.pdf/.test(e.message));
  await assert.rejects(up(u, { file: '' }), { status: 400 });
  await assert.rejects(up(u, { file: Buffer.alloc(10 * 1024 * 1024 + 1, 0x25).toString('base64') }), (e) => e.status === 400 && /te groot/.test(e.message));
  await assert.rejects(up(u, { expires: '30-06-2027' }), { status: 400 });
  // een foto en een tekstbestand mogen; de bestandsnaam wordt opgeschoond
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const p = (await up(u, { fileName: 'map/foto "vluchtplan".PNG', category: 'vluchtplan', title: 'Vluchtplan', file: png.toString('base64') })).jsonBody;
  assert.deepEqual([p.fileName, p.contentType], ['map_foto _vluchtplan_.PNG', 'image/png']);
  assert.equal((await run(d.listDocuments, u)).jsonBody.documents.length, 1);
  // bon: de datum van de aankoop als periode (jaarmap en volgorde); blijft staan bij wijzigen zonder periode
  await assert.rejects(up(u, { period: '03-11-2026' }), { status: 400 });
  const bon = (await up(u, { fileName: 'bon.png', category: 'bon', title: '2026-11-03 Winkel € 23,50', period: '2026-11-03', file: png.toString('base64') })).jsonBody;
  assert.equal(bon.period, '2026-11-03');
  assert.equal((await run(d.updateDocument, u, { params: { id: bon.id }, body: { category: 'bon', title: 'Andere titel' } })).jsonBody.period, '2026-11-03');
});

test('administraties zijn gescheiden: een andere organisatie ziet of opent de documenten niet', async () => {
  const a = beheerder('docc'), b = beheerder('docd');
  const doc = (await up(a)).jsonBody;
  assert.deepEqual((await run(d.listDocuments, b)).jsonBody.documents, []);
  await assert.rejects(run(d.downloadDocument, b, { params: { id: doc.id } }), { status: 404 });
  await assert.rejects(run(d.updateDocument, b, { params: { id: doc.id }, body: { title: 'x', category: 'ri' } }), { status: 404 });
  await run(d.deleteDocument, b, { params: { id: doc.id } });   // geen effect op a
  assert.deepEqual((await run(d.downloadDocument, a, { params: { id: doc.id } })).body, PDF);
});

test('bureau bij een document: kiezen, wijzigen, en afleiden bij oude documenten uit Portabase', async () => {
  const u = beheerder('docbur'), repo = base.forInstance('docbur');
  await base.saveAgency({ id: 'burdoca1', name: 'Bureau Een' });
  await base.saveAgency({ id: 'burdocb2', name: 'Bureau Twee' });
  // kiezen bij uploaden; een onbekend bureau mag niet
  await assert.rejects(up(u, { agencyId: 'bestaatniet' }), { status: 400 });
  const a = (await up(u, { agencyId: 'burdoca1' })).jsonBody;
  assert.equal(a.agencyId, 'burdoca1');
  // wijzigen zonder agencyId laat het bureau staan; null maakt het een eigen document
  assert.equal((await run(d.updateDocument, u, { params: { id: a.id }, body: { title: 'x', category: 'ri' } })).jsonBody.agencyId, 'burdoca1');
  assert.equal((await run(d.updateDocument, u, { params: { id: a.id }, body: { title: 'x', category: 'ri', agencyId: null } })).jsonBody.agencyId, null);
  // oude documenten (zonder het veld): uit pdl:<bureau>, uit de uitbetalingen en uit de notitie
  await repo.saveDocument({ id: '1111111111111111', title: 'Jaaroverzicht', category: 'jaaroverzicht', note: 'Uit Portabase.', fileName: 'j.pdf', contentType: 'application/pdf', size: 1, by: 'x', at: '2026-01-01T00:00:00Z' });
  await repo.saveDocument({ id: '2222222222222222', title: 'Uitbetaling', category: 'uitbetaling', note: '', fileName: 'u.pdf', contentType: 'application/pdf', size: 1, by: 'x', at: '2026-01-01T00:00:00Z' });
  await repo.saveDocument({ id: '3333333333333333', title: 'Formulier', category: 'formulier', note: 'Uit Portabase (Bureau Twee).', fileName: 'f.pdf', contentType: 'application/pdf', size: 1, by: 'x', at: '2026-01-01T00:00:00Z' });
  await repo.saveDocument({ id: '4444444444444444', title: 'Eigen', category: 'overig', note: '', fileName: 'e.pdf', contentType: 'application/pdf', size: 1, by: 'x', at: '2026-01-01T00:00:00Z' });
  await repo.setAgencyLinks([{ agencyId: 'burdoca1', from: null, to: null }]);
  await repo.setDownloadSync('burdoca1', { items: { k1: { docId: '1111111111111111', version: 'v' } } });
  await repo.savePayouts([{ agencyId: 'burdocb2', number: 'B26.01354', docId: '2222222222222222' }]);
  const by = Object.fromEntries((await run(d.listDocuments, u)).jsonBody.documents.map((x) => [x.id, x.agencyId]));
  assert.deepEqual([by['1111111111111111'], by['2222222222222222'], by['3333333333333333'], by['4444444444444444'], by[a.id]], ['burdoca1', 'burdocb2', 'burdocb2', null, null]);
  // er is niets weggeschreven
  assert.equal((await repo.getDocument('1111111111111111')).agencyId, undefined);
});
