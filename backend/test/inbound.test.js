const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { dkimSign } = require('mailauth/lib/dkim/sign');
const { createRepo } = require('../src/repo');
const inbound = require('../src/inbound');
const admin = require('../src/admin-handlers');

// Facturen per mail, met echt ondertekende mails (DKIM) en een echte Azurite (Table en Blob). De DNS is nagemaakt.
const PORT = 10134, BLOB_PORT = 10135;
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-in-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', String(PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  azuriteBlob = spawn(process.execPath, [require.resolve('azurite/dist/src/blob/main.js'), '--silent', '--location', dir, '--blobPort', String(BLOB_PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(PORT); await waitForPort(BLOB_PORT);
  base = createRepo(CONN);
});
test.after(() => { azurite.kill(); azuriteBlob.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });

const KEY = 'geheime-sleutel', env = { INBOUND_MAIL_DOMAIN: 'bon.voorbeeld.nl', INBOUND_MAIL_KEY: KEY };
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const dnsError = (code) => Object.assign(new Error(code), { code });
const resolver = async (name) => { if (name.startsWith('s1._domainkey.')) return [[`v=DKIM1; k=rsa; p=${publicKey.toString('base64')}`]]; throw dnsError('ENOTFOUND'); };
const platform = { email: 'p@voorbeeld.nl', platformAdmin: true, instanceId: null };
const beheerder = (org, modules = ['documenten', 'financieel']) => ({ email: `m@${org}.nl`, role: 'beheerder', instanceId: org, modules });
const PDF = Buffer.from('%PDF-1.4\n% factuur\n'), JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);

let n = 0;
async function mail({ from, files = [{ name: 'factuur.pdf', data: PDF }], subject = 'Fwd: factuur', id = `<m${++n}@x>`, sign, extraHeader = '', signOpts = {} }) {
  const parts = files.map((f) => `--b\r\nContent-Type: ${f.type || 'application/octet-stream'}; name="${f.name}"\r\nContent-Disposition: ${f.inline ? 'inline' : 'attachment'}; filename="${f.name}"\r\n${f.inline ? 'Content-ID: <logo>\r\n' : ''}Content-Transfer-Encoding: base64\r\n\r\n${f.data.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`).join('');
  const raw = `${extraHeader}From: Test <${from}>\r\nTo: x@bon.voorbeeld.nl\r\nSubject: ${subject}\r\nMessage-ID: ${id}\r\nDate: Sun, 27 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhierbij\r\n${parts}--b--\r\n`;
  const domain = sign === undefined ? from.split('@')[1] : sign;
  return domain ? (await dkimSign(raw, { signTime: new Date(), signatureData: [{ signingDomain: domain, selector: 's1', privateKey, ...signOpts }] })).signatures + raw : raw;
}
function formOf(raw, recipient, { key = KEY, at = Date.now() } = {}) {
  const f = new FormData(), timestamp = String(Math.floor(at / 1000)), token = crypto.randomBytes(25).toString('hex');
  for (const [k, v] of Object.entries({ recipient, timestamp, token, signature: crypto.createHmac('sha256', key).update(timestamp + token).digest('hex'), 'body-mime': raw })) f.set(k, v);
  return f;
}
const receive = (raw, recipient, { opts, ...extra } = {}) => inbound.receiveMail({ repo: base, env, resolver, form: formOf(raw, recipient, opts), ...extra });
async function org(id, { modules = ['documenten', 'financieel'], alias = id } = {}) {
  await base.saveOrganisation({ id, name: id, status: 'active' });
  await base.saveMembership({ orgId: id, email: `m@${id}.nl`, role: 'beheerder' });
  await base.setPlan(id, { modules: Object.fromEntries(modules.map((m) => [m, { on: true }])), pricing: {} });
  if (alias) await inbound.putMailAddress({ user: platform, repo: base, params: { id }, body: { alias } });
  return base.forInstance(id);
}

test('een factuur van een lid komt in het bakje, met het bestand; dezelfde mail of hetzelfde bestand niet nog eens', async () => {
  const repo = await org('inba');
  const raw = await mail({ from: 'm@inba.nl' });
  assert.deepEqual((await receive(raw, 'INBA@bon.voorbeeld.nl')).results, ['ontvangen']);
  const [item] = await repo.listInbox();
  assert.deepEqual([item.from, item.subject, item.fileName, item.contentType, item.size], ['m@inba.nl', 'Fwd: factuur', 'factuur.pdf', 'application/pdf', PDF.length]);
  assert.deepEqual(await repo.getDocumentFile(item.id), PDF);
  assert.deepEqual((await receive(raw, 'inba@bon.voorbeeld.nl')).results, ['dubbel']);
  assert.deepEqual((await receive(await mail({ from: 'm@inba.nl' }), 'inba@bon.voorbeeld.nl')).results, ['dubbel']);   // nieuwe mail, zelfde bestand
  assert.equal((await repo.listInbox()).length, 1);
  assert.equal((await repo.listDocuments()).length, 0);   // pas een document als de gastouder hem opslaat
});

test('alleen met een geldige handtekening van de maildienst, en alleen als alles is ingesteld', async () => {
  const raw = await mail({ from: 'm@inba.nl' }), to = 'inba@bon.voorbeeld.nl';
  await assert.rejects(receive(raw, to, { opts: { key: 'fout' } }), { status: 403 });
  await assert.rejects(receive(raw, to, { opts: { at: Date.now() - 25 * 3600 * 1000 } }), { status: 403 });
  await assert.rejects(inbound.receiveMail({ repo: base, env, form: new FormData() }), { status: 403 });
  await assert.rejects(receive(raw, to, { env: { INBOUND_MAIL_DOMAIN: 'bon.voorbeeld.nl' } }), { status: 404 });
  await assert.rejects(receive(raw, to, { env: { INBOUND_MAIL_KEY: KEY } }), { status: 404 });
});

test('afzender: onbekend, nagemaakt of deels ondertekend wordt geweigerd; een toegevoegd adres mag', async () => {
  const repo = await org('inbb'), to = 'inbb@bon.voorbeeld.nl', u = beheerder('inbb');
  const outcome = async (m) => (await receive(await mail(m), to)).results[0];
  assert.equal(await outcome({ from: 'vreemd@elders.nl' }), 'afzender');
  assert.equal(await outcome({ from: 'm@inbb.nl', sign: null }), 'echtheid');            // geen handtekening
  assert.equal(await outcome({ from: 'm@inbb.nl', sign: 'kwaad.nl' }), 'echtheid');      // geldig, maar van een ander domein
  assert.equal(await outcome({ from: 'm@inbb.nl', signOpts: { maxBodyLength: 5 } }), 'echtheid');   // de bijlage valt buiten de handtekening
  const changed = (await mail({ from: 'm@inbb.nl' })).replace('hierbij', 'iets anders');
  assert.deepEqual((await receive(changed, to)).results, ['echtheid']);
  assert.notEqual(await outcome({ from: 'm@inbb.nl', extraHeader: 'From: Ander <vreemd@elders.nl>\r\n' }), 'ontvangen');   // twee afzenders
  assert.equal((await repo.listInbox()).length, 0);
  assert.deepEqual((await inbound.putMailSenders({ user: u, repo, body: { senders: ['Prive@Elders.nl', 'prive@elders.nl'] } })).jsonBody.senders, ['prive@elders.nl']);
  assert.equal(await outcome({ from: 'prive@elders.nl' }), 'ontvangen');
  const info = (await inbound.getInboundMail({ user: u, repo, env })).jsonBody;
  assert.deepEqual([info.address, info.members, info.senders, info.waiting, info.rejected.length], ['inbb@bon.voorbeeld.nl', ['m@inbb.nl'], ['prive@elders.nl'], 1, 6]);
  assert.deepEqual([info.rejected[5].from, info.rejected[5].reason], ['vreemd@elders.nl', 'afzender']);
});

test('DNS even weg: een fout, zodat de maildienst het opnieuw probeert; daarna lukt het', async () => {
  const repo = await org('inbc'), raw = await mail({ from: 'm@inbc.nl' }), to = 'inbc@bon.voorbeeld.nl';
  await assert.rejects(receive(raw, to, { resolver: async () => { throw dnsError('ETIMEOUT'); } }), { status: 503 });
  assert.equal((await repo.getRejectedMail()).length, 0);
  assert.deepEqual((await receive(raw, to)).results, ['ontvangen']);
});

test('bijlagen: alleen echte pdf en foto, geen logo; zonder bruikbare bijlage geweigerd', async () => {
  const repo = await org('inbd'), to = 'inbd@bon.voorbeeld.nl';
  const files = [{ name: 'factuur.pdf', data: PDF }, { name: 'nep.pdf', data: Buffer.from('MZ geen pdf') }, { name: 'logo.jpg', data: JPG, inline: true, type: 'image/jpeg' }, { name: 'bon/foto.exe', data: JPG }];
  assert.deepEqual((await receive(await mail({ from: 'm@inbd.nl', files }), to)).results, ['ontvangen']);
  assert.deepEqual((await repo.listInbox()).map((x) => [x.fileName, x.contentType]).sort(), [['bon_foto.jpg', 'image/jpeg'], ['factuur.pdf', 'application/pdf']]);
  assert.deepEqual((await receive(await mail({ from: 'm@inbd.nl', files: [] }), to)).results, ['bijlage']);
  const many = Array.from({ length: 14 }, (_, i) => ({ content: Buffer.concat([PDF, Buffer.from([i])]), filename: `${i}.pdf` }));
  assert.equal(inbound.usableFiles(many).length, 10);
});

test('module uit, verwijderde organisatie of onbekend adres: niets opgeslagen, en gescheiden per organisatie', async () => {
  const off = await org('inbe', { modules: ['financieel'] }), other = await org('inbf');
  assert.deepEqual((await receive(await mail({ from: 'm@inbe.nl' }), 'inbe@bon.voorbeeld.nl')).results, ['uit']);
  assert.deepEqual((await receive(await mail({ from: 'm@inbe.nl' }), 'inbf@bon.voorbeeld.nl')).results, ['afzender']);   // lid van een andere organisatie
  assert.deepEqual((await receive(await mail({ from: 'm@inbf.nl' }), 'bestaatniet@bon.voorbeeld.nl, inbf@elders.nl')).results, []);
  await base.saveOrganisation({ ...(await base.getOrganisation('inbf')), status: 'deleted', deletedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual((await receive(await mail({ from: 'm@inbf.nl' }), 'inbf@bon.voorbeeld.nl')).results, ['uit']);
  assert.equal((await off.listInbox()).length + (await other.listInbox()).length, 0);
});

test('adres per organisatie: uniek, gereserveerd, wijzigen; een oud adres gaat nooit naar een ander', async () => {
  await org('inbg', { alias: '' }); await org('inbh', { alias: '' });
  const put = (id, alias, user = platform) => inbound.putMailAddress({ user, repo: base, params: { id }, body: { alias } });
  await assert.rejects(put('inbg', 'gastouderg', beheerder('inbg')), { status: 403 });
  await assert.rejects(put('bestaatniet', 'abc'), { status: 404 });
  for (const a of ['info', 'ab', 'a..b', '-abc', 'met spatie', 'a@b.nl', 'a'.repeat(41)]) await assert.rejects(put('inbg', a), { status: 400 }, a);
  assert.equal((await put('inbg', ' GastouderG ')).jsonBody.mailAlias, 'gastouderg');
  await assert.rejects(put('inbh', 'gastouderg'), { status: 409 });
  await put('inbg', 'nieuw.adres');
  await assert.rejects(put('inbh', 'gastouderg'), { status: 409 });
  assert.deepEqual((await receive(await mail({ from: 'm@inbg.nl' }), 'gastouderg@bon.voorbeeld.nl')).results, []);
  assert.deepEqual((await receive(await mail({ from: 'm@inbg.nl' }), 'nieuw.adres@bon.voorbeeld.nl')).results, ['ontvangen']);
  const list = (await admin.listOrganisations({ user: platform, repo: base, env })).jsonBody;
  assert.deepEqual([list.inboundDomain, list.organisations.find((o) => o.id === 'inbg').mailAlias, list.organisations.find((o) => o.id === 'inbh').mailAlias], ['bon.voorbeeld.nl', 'nieuw.adres', null]);
  await put('inbg', 'gastouderg');   // terug naar het eigen oude adres mag
  await put('inbg', '');
  assert.equal((await inbound.getInboundMail({ user: beheerder('inbg'), repo: base.forInstance('inbg'), env })).jsonBody.address, null);
});

test('instellingen alleen voor de beheerder met beide modules', async () => {
  const repo = base.forInstance('inba');
  await assert.rejects(inbound.getInboundMail({ user: beheerder('inba', ['financieel']), repo, env }), { status: 403 });
  await assert.rejects(inbound.putMailSenders({ user: { ...beheerder('inba'), role: 'gebruiker' }, repo, body: { senders: [] } }), { status: 403 });
  await assert.rejects(inbound.putMailSenders({ user: beheerder('inba'), repo, body: { senders: ['geen adres'] } }), { status: 400 });
});

test('export bevat het bakje; definitief verwijderen ruimt gegevens, bestanden en het adres op', async () => {
  const repo = await org('inbi');
  await receive(await mail({ from: 'm@inbi.nl' }), 'inbi@bon.voorbeeld.nl');
  const [item] = await repo.listInbox();
  const zip = await admin.exportData({ user: beheerder('inbi'), repo, query: { format: 'zip' } });
  assert.ok(zip.body.includes('documenten/binnengekomen/factuur.pdf'));
  assert.deepEqual((await admin.exportData({ user: beheerder('inbi'), repo, query: {} })).jsonBody.settings.inbox.map((x) => x.id), [item.id]);
  await base.saveOrganisation({ ...(await base.getOrganisation('inbi')), status: 'deleted', deletedAt: '2026-01-01T00:00:00.000Z' });
  await admin.purgeOrganisation({ user: platform, repo: base, params: { id: 'inbi' }, body: { confirm: 'inbi' } });
  assert.deepEqual([await repo.listInbox(), await repo.getDocumentFile(item.id), await base.getMailAlias('inbi')], [[], null, null]);
});

test('bakje: bekijken, lezen (één keer), opslaan als kosten met document en koppeling, en weggooien', async () => {
  const inbox = require('../src/inbox');
  const repo = await org('inbj'), u = beheerder('inbj'), to = 'inbj@bon.voorbeeld.nl';
  const TWEE = Buffer.from('%PDF-1.4\n% twee\n');
  await receive(await mail({ from: 'm@inbj.nl', files: [{ name: 'factuur.pdf', data: PDF }, { name: 'reclame.pdf', data: TWEE }] }), to);
  const items = (await inbox.listInbox({ user: u, repo })).jsonBody.items, item = items.find((x) => x.fileName === 'factuur.pdf'), weg = items.find((x) => x.fileName === 'reclame.pdf');
  assert.equal(item.hash, undefined);
  const params = { id: item.id }, body = { date: '2026-12-20', amount: '23,50', category: 'speelgoed', description: 'Speelgoed & Co' };
  for (const user of [{ ...u, role: 'gebruiker' }, beheerder('inbj', ['financieel']), beheerder('inbj', ['documenten'])]) {
    for (const fn of ['listInbox', 'downloadInbox', 'scanInbox', 'bookInbox', 'deleteInbox']) await assert.rejects(inbox[fn]({ user, repo, params, body }), { status: 403 }, fn);
  }
  await assert.rejects(inbox.downloadInbox({ user: beheerder('inba'), repo: base.forInstance('inba'), params }), { status: 404 });   // van een andere organisatie
  const dl = await inbox.downloadInbox({ user: u, repo, params });
  assert.deepEqual(dl.body, PDF);
  assert.match(dl.headers['content-disposition'], /^attachment; filename="factuur.pdf"/);
  // lezen: een pdf met het factuurmodel, en de tweede keer uit de opslag
  const di = { DOCINTEL_ENDPOINT: 'https://di.example.test', DOCINTEL_KEY: 'k' }, calls = [];
  const fetchImpl = async (url) => { calls.push(url); return calls.length === 1 ? { status: 202, headers: { get: () => 'https://di.example.test/r' } }
    : { ok: true, status: 200, json: async () => ({ status: 'succeeded', analyzeResult: { documents: [{ fields: { VendorName: { valueString: 'Speelgoed & Co' }, InvoiceDate: { valueDate: '2026-12-20' }, InvoiceTotal: { valueCurrency: { amount: 23.5, currencyCode: 'EUR' } } } }] } }) }; };
  for (let i = 0; i < 2; i++) assert.deepEqual((await inbox.scanInbox({ user: u, repo, params, env: di, fetchImpl, pollMs: 1 })).jsonBody, { merchant: 'Speelgoed & Co', date: '2026-12-20', total: 23.5 });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /prebuilt-invoice:analyze/);
  await assert.rejects(inbox.scanInbox({ user: u, repo, params: { id: weg.id }, env: {} }), { status: 501 });
  // opslaan: ongeldig verandert niets; daarna document (zelfde bestand), kostenpost en koppeling aan de afschrijving
  await repo.saveBankTxs([{ id: 'abcdef0123456789', accountId: 'rek00001', date: '2026-12-22', amount: -23.5, counterparty: 'Speelgoed', description: '', category: 'overig', include: true }]);
  await assert.rejects(inbox.bookInbox({ user: u, repo, params, body: { ...body, amount: 0 } }), { status: 400 });
  assert.deepEqual([(await repo.listDocuments()).length, (await repo.listInbox()).length], [0, 2]);
  const saved = (await inbox.bookInbox({ user: u, repo, params, body })).jsonBody;
  assert.deepEqual([saved.amount, saved.documentId, saved.bankTx.id], [23.5, item.id, 'abcdef0123456789']);
  const [doc] = await repo.listDocuments();
  assert.deepEqual([doc.title, doc.category, doc.period, doc.fileName], ['2026-12-20 Speelgoed & Co € 23,50', 'bon', '2026-12-20', 'factuur 2026-12-20 Speelgoed & Co 23,50.pdf']);
  assert.deepEqual(await repo.getDocumentFile(doc.id), PDF);
  await assert.rejects(inbox.bookInbox({ user: u, repo, params, body }), { status: 404 });
  // halverwege blijven hangen: opnieuw opslaan maakt geen tweede kostenpost, weggooien laat het bestand van het document staan
  await repo.saveInboxItem(item);
  assert.equal((await inbox.bookInbox({ user: u, repo, params, body })).jsonBody.id, saved.id);
  assert.equal((await repo.listCosts()).length, 1);
  await repo.saveInboxItem(item);
  await inbox.deleteInbox({ user: u, repo, params });
  assert.deepEqual(await repo.getDocumentFile(item.id), PDF);
  await inbox.deleteInbox({ user: u, repo, params: { id: weg.id } });
  assert.deepEqual([await repo.listInbox(), await repo.getDocumentFile(weg.id)], [[], null]);
});

test('gemailde factuur: koppelt tot 45 dagen na de factuurdatum, een gewone bon tot 14; elke maand de juiste betaling', async () => {
  const inbox = require('../src/inbox'), bank = require('../src/bank'), costs = require('../src/costs');
  const repo = await org('inbk'), u = beheerder('inbk'), to = 'inbk@bon.voorbeeld.nl';
  const invoice = async (date, amount) => {
    await receive(await mail({ from: 'm@inbk.nl', files: [{ name: 'f.pdf', data: Buffer.from(`%PDF-1.4 ${date} ${amount}`) }] }), to);
    const [item] = await repo.listInbox();
    return (await inbox.bookInbox({ user: u, repo, params: { id: item.id }, body: { date, amount, category: 'overig', description: 'Abonnement' } })).jsonBody;
  };
  const tx = (id, date, amount) => ({ id, accountId: 'rek00001', date, amount, counterparty: 'X', description: '', category: 'overig', include: true });
  // al geïmporteerd: 45 dagen later wel, 46 dagen niet, en een gewone bon niet na 45 dagen (ook niet als het verzoek erom vraagt)
  await repo.saveBankTxs([tx('aaaaaaaaaaaaaaa1', '2026-02-15', -10), tx('aaaaaaaaaaaaaaa2', '2026-02-16', -11), tx('aaaaaaaaaaaaaaa3', '2026-02-15', -12)]);
  assert.equal((await invoice('2026-01-01', 10)).bankTx.id, 'aaaaaaaaaaaaaaa1');
  assert.equal((await invoice('2026-01-01', 11)).bankTx, undefined);
  const bon = (await costs.createCost({ user: u, repo, body: { date: '2026-01-01', amount: 12, category: 'overig', description: 'Bon', viaMail: true } })).jsonBody;
  assert.deepEqual([bon.bankTx, bon.viaMail], [undefined, undefined]);
  // later geïmporteerd, nieuwste regel eerst: elke betaling bij de factuur van zijn eigen maand
  const nov = await invoice('2026-11-01', 20), dec = await invoice('2026-12-01', 20), laat = await invoice('2026-11-02', 30);
  const acc = (await bank.createBankAccount({ user: u, repo, body: { name: 'Zakelijk', kind: 'zakelijk' } })).jsonBody;
  const ntry = (date, amount) => `<Ntry><Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${date}</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><Cdtr><Nm>X</Nm></Cdtr></RltdPties></TxDtls></NtryDtls></Ntry>`;
  const content = `<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt>${ntry('2026-12-10', '20.00')}${ntry('2026-12-05', '30.00')}${ntry('2026-11-12', '20.00')}</Stmt></BkToCstmrStmt></Document>`;
  assert.equal((await bank.importBank({ user: u, repo, body: { accountId: acc.id, content } })).jsonBody.matched, 3);
  const by = (date) => repo.listBankTx().then((l) => l.find((t) => t.date === date).costId);
  assert.deepEqual([await by('2026-11-12'), await by('2026-12-10'), await by('2026-12-05')], [nov.id, dec.id, laat.id]);
});
