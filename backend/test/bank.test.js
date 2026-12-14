const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createRepo } = require('../src/repo');
const b = require('../src/bank');
const c = require('../src/costs');
const { parseStatement, parseAmount, parseDate } = require('../src/bankparse');

// Module Financieel plus: bankrekeningen en afschriften importeren. Het inlezen is los te testen; de rest tegen een echte Azurite (Table).
const PORT = 10127;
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azurite-bank-'));
  azurite = spawn(process.execPath, [require.resolve('azurite/dist/src/table/main.js'), '--silent', '--location', dir, '--tablePort', String(PORT), '--skipApiVersionCheck'], { stdio: 'inherit' });
  await waitForPort(PORT);
  base = createRepo(CONN);
});
test.after(() => { azurite.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const beheerder = (org, modules = ['financieel']) => ({ email: `beh@${org}.nl`, kind: 'local', role: 'beheerder', instanceId: org, modules });
const gebruiker = (org, modules = ['financieel']) => ({ email: `geb@${org}.nl`, kind: 'local', role: 'gebruiker', instanceId: org, modules });
const run = (fn, user, extra = {}) => fn({ user, repo: base.forInstance(user.instanceId), env: {}, params: {}, query: {}, ...extra });

// Voorbeelden met verzonnen gegevens.
const KNAB = `KNAB EXPORT;;;;;;;;;;;;;;;
Rekeningnummer;Transactiedatum;Valutacode;CreditDebet;Bedrag;Tegenrekeningnummer;Tegenrekeninghouder;Valutadatum;Betaalwijze;Omschrijving;Type betaling;Machtigingsnummer;Incassant ID;Adres;Referentie;Boekdatum
NL27KNAB0000000001;14-03-2026;EUR;D;12,50;NL41BANK0000000002;Speelgoedwinkel;14-03-2026;Betaalpas;Duplo;;;;;;14-03-2026
NL27KNAB0000000001;15-03-2026;EUR;C;1.234,56;NL14BANK0000000003;Gastouderbureau;15-03-2026;Overboeking;"Uitbetaling februari; kind";;;;;;15-03-2026
NL27KNAB0000000001;15-03-2026;EUR;D;3,20;;Bakker;15-03-2026;Betaalpas;Brood;;;;;;15-03-2026
NL27KNAB0000000001;15-03-2026;EUR;D;3,20;;Bakker;15-03-2026;Betaalpas;Brood;;;;;;15-03-2026
`;
const ING = `"Datum","Naam / Omschrijving","Rekening","Tegenrekening","Code","Af Bij","Bedrag (EUR)","Mutatiesoort","Mededelingen"
"20260301","Supermarkt","NL06INGB0000000009","","BA","Af","25,10","Betaalautomaat","Fruit"
`;
const RABO = `"IBAN/BBAN","Munt","BIC","Volgnr","Datum","Rentedatum","Bedrag","Saldo na trn","Tegenrekening IBAN/BBAN","Naam tegenpartij","Omschrijving-1","Omschrijving-2","Omschrijving-3"
"NL08RABO0000000008","EUR","RABONL2U","000000000000000001","2026-04-02","2026-04-02","-7,95","+100,00","","Boekhandel","Boek","over","spelen"
`;
const CAMT = `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Acct><Id><IBAN>NL27KNAB0000000001</IBAN></Id></Acct>
<Ntry><Amt Ccy="EUR">45.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-05-01</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Verzekeraar &amp; Co</Nm></Cdtr><CdtrAcct><Id><IBAN>NL84BANK0000000004</IBAN></Id></CdtrAcct></RltdPties><RmtInf><Ustrd>Premie mei</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
<Ntry><Amt Ccy="EUR">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-05-02</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><Dbtr><Nm>Bureau</Nm></Dbtr></RltdPties><RmtInf><Ustrd>April</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;

test('afschriften inlezen: Knab, ING, Rabobank en CAMT.053', () => {
  assert.equal(parseAmount('1.234,56'), 1234.56); assert.equal(parseAmount('-7,95'), -7.95); assert.equal(parseAmount('+100,00'), 100); assert.equal(parseAmount('12.5'), 12.5); assert.equal(parseAmount('x'), null);
  assert.equal(parseDate('20260301'), '2026-03-01'); assert.equal(parseDate('1-3-2026'), '2026-03-01'); assert.equal(parseDate('2026-03-01'), '2026-03-01'); assert.equal(parseDate('maart'), null);
  const k = parseStatement(KNAB);
  assert.deepEqual(k.map((r) => [r.date, r.amount, r.counterparty, r.description]), [['2026-03-14', -12.5, 'Speelgoedwinkel', 'Duplo'], ['2026-03-15', 1234.56, 'Gastouderbureau', 'Uitbetaling februari; kind'], ['2026-03-15', -3.2, 'Bakker', 'Brood'], ['2026-03-15', -3.2, 'Bakker', 'Brood']]);
  assert.equal(k[0].ownIban, 'NL27KNAB0000000001'); assert.equal(k[0].counterIban, 'NL41BANK0000000002');
  assert.deepEqual(parseStatement(ING).map((r) => [r.date, r.amount, r.counterparty, r.description, r.ownIban]), [['2026-03-01', -25.1, 'Supermarkt', 'Fruit', 'NL06INGB0000000009']]);
  assert.deepEqual(parseStatement(RABO).map((r) => [r.date, r.amount, r.counterparty, r.description]), [['2026-04-02', -7.95, 'Boekhandel', 'Boek over spelen']]);
  assert.deepEqual(parseStatement(CAMT).map((r) => [r.date, r.amount, r.counterparty, r.counterIban, r.description, r.ownIban]), [['2026-05-01', -45, 'Verzekeraar & Co', 'NL84BANK0000000004', 'Premie mei', 'NL27KNAB0000000001'], ['2026-05-02', 100, 'Bureau', '', 'April', 'NL27KNAB0000000001']]);
  assert.throws(() => parseStatement('a;b\n1;2\n'), /datum en bedrag/);
});

test('rekeningen, importeren zonder dubbelen, aan/uit, soort, koppelen en verwijderen', async () => {
  const u = beheerder('banka');
  await assert.rejects(run(b.listBankAccounts, gebruiker('banka')), { status: 403 });
  await assert.rejects(run(b.createBankAccount, beheerder('banka', []), { body: { name: 'x', kind: 'zakelijk' } }), (e) => e.status === 403 && e.extra.code === 'module_off');
  await assert.rejects(run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'privé' } }), { status: 400 });
  await assert.rejects(run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'gemengd', iban: 'geen iban' } }), { status: 400 });
  // IBAN-controle (mod 97): een getypt cijfer verkeerd wordt geweigerd, net als een Nederlands IBAN met een verkeerde lengte.
  assert.equal(b.ibanOk('NL91ABNA0417164300'), true);
  await assert.rejects(run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'gemengd', iban: 'NL91ABNA0417164301' } }), (e) => e.status === 400 && /controlegetal/.test(e.message));
  await assert.rejects(run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'gemengd', iban: 'NL91ABNA041716430' } }), (e) => e.status === 400 && /18 tekens/.test(e.message));
  // Een rekeningnummer zonder IBAN (spaarrekening) mag ook; met rare tekens niet.
  const spaar = (await run(b.createBankAccount, u, { body: { name: 'Spaar', kind: 'zakelijk', iban: '1234 5678' } })).jsonBody;
  assert.equal(spaar.iban, '12345678');
  await assert.rejects(run(b.createBankAccount, u, { body: { name: 'Spaar', kind: 'zakelijk', iban: '12/34' } }), { status: 400 });
  await run(b.deleteBankAccount, u, { params: { id: spaar.id } });
  const gem = (await run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'gemengd', iban: 'nl27 knab 0000 0000 01' } })).jsonBody;
  assert.equal(gem.iban, 'NL27KNAB0000000001');
  const zak = (await run(b.createBankAccount, u, { body: { name: 'ING zakelijk', kind: 'zakelijk' } })).jsonBody;
  // verkeerde rekening
  await assert.rejects(run(b.importBank, u, { body: { accountId: gem.id, content: ING } }), (e) => e.status === 400 && /niet van Knab/.test(e.message));
  await assert.rejects(run(b.importBank, u, { body: { accountId: gem.id, content: 'onzin' } }), { status: 400 });
  const imp = (await run(b.importBank, u, { body: { accountId: gem.id, content: KNAB } })).jsonBody;
  assert.deepEqual(imp, { added: 4, skipped: 0, matched: 0, from: '2026-03-14', to: '2026-03-15' });
  // nog een keer: niets dubbel
  assert.deepEqual((await run(b.importBank, u, { body: { accountId: gem.id, content: KNAB } })).jsonBody.added, 0);
  assert.equal((await run(b.importBank, u, { body: { accountId: zak.id, content: ING } })).jsonBody.added, 1);
  let txs = (await run(b.listBankTransactions, u, { query: { year: '2026' } })).jsonBody.transactions;
  assert.equal(txs.length, 5);
  // gemengd: alles uit; zakelijk: alles aan; bijgeschreven regels hebben geen soort
  assert.ok(txs.filter((t) => t.accountId === gem.id).every((t) => t.include === false));
  assert.ok(txs.filter((t) => t.accountId === zak.id).every((t) => t.include === true));
  const duplo = txs.find((t) => t.description === 'Duplo'), bureau = txs.find((t) => t.amount > 0);
  assert.equal(bureau.category, null); assert.equal(duplo.category, 'overig');
  // aanzetten en soort kiezen
  const upd = (await run(b.updateBankTransaction, u, { params: { id: duplo.id }, body: { include: true, category: 'speelgoed' } })).jsonBody;
  assert.deepEqual([upd.include, upd.category], [true, 'speelgoed']);
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: bureau.id }, body: { category: 'eten' } }), { status: 400 });
  // koppelen aan een handmatige kostenpost; een tweede regel aan dezelfde post kan niet
  const cost = (await run(c.createCost, u, { body: { date: '2026-03-14', amount: 12.5, category: 'cadeaus', description: 'Duplo (bon)' } })).jsonBody;
  assert.equal((await run(b.updateBankTransaction, u, { params: { id: duplo.id }, body: { costId: cost.id } })).jsonBody.category, 'cadeaus');   // de soort komt van de kostenpost
  const brood = txs.find((t) => t.description === 'Brood');
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: brood.id }, body: { costId: cost.id } }), (e) => e.status === 400 && /andere bankregel/.test(e.message));
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: duplo.id }, body: { costId: 'bestaatniet1' } }), { status: 400 });
  // kostenpost verwijderen: de koppeling verdwijnt
  await run(c.deleteCost, u, { params: { id: cost.id } });
  assert.equal((await base.forInstance('banka').getBankTx(duplo.id)).costId, null);
  // regel verwijderen en weer importeren: komt terug
  assert.equal((await run(b.deleteBankTransaction, u, { params: { id: brood.id } })).status, 204);
  assert.equal((await run(b.importBank, u, { body: { accountId: gem.id, content: KNAB } })).jsonBody.added, 1);
  // andere administratie ziet niets
  assert.deepEqual((await run(b.listBankTransactions, beheerder('bankb'))).jsonBody.transactions, []);
  await assert.rejects(run(b.updateBankTransaction, beheerder('bankb'), { params: { id: duplo.id }, body: { include: false } }), { status: 404 });
  // rekening verwijderen: met haar regels
  const accs = (await run(b.listBankAccounts, u)).jsonBody.accounts;
  assert.deepEqual(accs.map((a) => [a.name, a.transactions]), [['ING zakelijk', 1], ['Knab', 4]]);
  assert.equal((await run(b.deleteBankAccount, u, { params: { id: gem.id } })).status, 204);
  txs = (await run(b.listBankTransactions, u)).jsonBody.transactions;
  assert.deepEqual(txs.map((t) => t.accountId), [zak.id]);
});

test('bijschrijvingen verdelen over kinderen en maanden, of overslaan', async () => {
  const u = beheerder('bankc');
  const repo = base.forInstance('bankc');
  await repo.saveChild({ id: 'kida', name: 'Anna', firstName: 'Anna', lastName: '', birthDate: '2024-01-01', parents: ['', ''], contracts: [], holidays: [] });
  await repo.saveChild({ id: 'kidb', name: 'Bas', firstName: 'Bas', lastName: '', birthDate: '2024-01-01', parents: ['', ''], contracts: [], holidays: [] });
  const acc = (await run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'zakelijk', iban: 'NL27KNAB0000000001' } })).jsonBody;
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB } });
  const txs = (await run(b.listBankTransactions, u)).jsonBody.transactions;
  const pay = txs.find((t) => t.amount > 0), out = txs.find((t) => t.amount < 0);
  const put = (body, id = pay.id) => run(b.updateBankTransaction, u, { params: { id }, body });
  // twee kinderen, één betaling (1234,56), met een deel voor een vorige maand
  const r = (await put({ allocations: [{ childId: 'kida', month: '2026-02', amount: '600,00' }, { childId: 'kidb', month: '2026-02', amount: 600 }, { childId: 'kida', month: '2026-01', amount: 34.56 }] })).jsonBody;
  assert.deepEqual(r.allocations.map((x) => [x.childId, x.month, x.amount]), [['kida', '2026-02', 600], ['kidb', '2026-02', 600], ['kida', '2026-01', 34.56]]);
  // te veel, onbekend kind, dubbel, ongeldige maand, afgeschreven regel
  await assert.rejects(put({ allocations: [{ childId: 'kida', month: '2026-02', amount: 1234.57 }] }), (e) => e.status === 400 && /meer dan het bedrag/.test(e.message));
  await assert.rejects(put({ allocations: [{ childId: 'onbekend', month: '2026-02', amount: 1 }] }), { status: 400 });
  await assert.rejects(put({ allocations: [{ childId: 'kida', month: '2026-02', amount: 1 }, { childId: 'kida', month: '2026-02', amount: 2 }] }), { status: 400 });
  await assert.rejects(put({ allocations: [{ childId: 'kida', month: '2026-13', amount: 1 }] }), { status: 400 });
  await assert.rejects(put({ allocations: [{ childId: 'kida', month: '2026-02', amount: 0 }] }), { status: 400 });
  await assert.rejects(put({ allocations: [] }, out.id), { status: 400 });
  await assert.rejects(put({ ignore: true }, out.id), { status: 400 });
  // overslaan (geen betaling voor de opvang) maakt de verdeling leeg; weer verdelen zet overslaan uit
  assert.deepEqual(((await put({ ignore: true })).jsonBody), { ...(await repo.getBankTx(pay.id)), id: pay.id });
  assert.deepEqual([(await repo.getBankTx(pay.id)).ignore, (await repo.getBankTx(pay.id)).allocations], [true, []]);
  assert.equal((await put({ allocations: [{ childId: 'kidb', month: '2026-03', amount: 10 }] })).jsonBody.ignore, false);
  await assert.rejects(run(b.updateBankTransaction, gebruiker('bankc'), { params: { id: pay.id }, body: { ignore: true } }), { status: 403 });
});

// Zoals de echte Knab-export (december 2026): CreditDebet voluit, bedragen zonder of met één decimaal, geen kolom Adres. Verzonnen gegevens.
const KNAB2 = (lines) => `Rekeningnummer;Transactiedatum;Valutacode;CreditDebet;Bedrag;Tegenrekeningnummer;Tegenrekeninghouder;Valutadatum;Betaalwijze;Omschrijving;Type betaling;Machtigingsnummer;Incassant ID;Referentie;Boekdatum
${lines.join('\n')}
`;
test('echte Knab-export: Afschrijvingen en Bijschrijvingen; leren van eerdere regels en eigen rekeningen', async () => {
  const csv = KNAB2([
    'NL48KNAB0000000011;21-10-2026;EUR;Afschrijvingen;27,99; ;Winkel 105;21-10-2026;Betaalautomaat;Plaats 21-10-2026 16:53 Pas: 0000;;;;REF1;21-10-2026',
    'NL48KNAB0000000011;16-10-2026;EUR;Afschrijvingen;349,3;NL62BANK0000000012;Gezamenlijke rekening;16-10-2026;Overboeking;september 2026;;;;REF2;16-10-2026',
    'NL48KNAB0000000011;16-10-2026;EUR;Afschrijvingen;100;87654321;Spaarrekening;16-10-2026;Overboeking;reservering;;;;REF3;16-10-2026',
    'NL48KNAB0000000011;13-10-2026;EUR;Afschrijvingen;15,98;NL08BANK0000000014;Webwinkel;14-10-2026;iDEAL;Webwinkel 123;;;;REF4;13-10-2026',
    'NL48KNAB0000000011;05-10-2026;EUR;Bijschrijvingen;501,35;NL78BANK0000000015;Gastouderbureau Test;05-10-2026;Ontvangen betaling;B26.00089 sep 2026/APPEL, 20261005;;;;REF5;05-10-2026']);
  assert.deepEqual(parseStatement(csv).map((r) => [r.date, r.amount, r.counterIban]), [['2026-10-21', -27.99, ''], ['2026-10-16', -349.3, 'NL62BANK0000000012'], ['2026-10-16', -100, '87654321'], ['2026-10-13', -15.98, 'NL08BANK0000000014'], ['2026-10-05', 501.35, 'NL78BANK0000000015']]);
  const u = beheerder('bankk');
  const acc = (await run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'zakelijk', iban: 'NL48KNAB0000000011' } })).jsonBody;
  await run(b.createBankAccount, u, { body: { name: 'Spaar', kind: 'zakelijk', iban: '87654321' } });
  assert.equal((await run(b.importBank, u, { body: { accountId: acc.id, content: csv } })).jsonBody.added, 5);
  let txs = (await run(b.listBankTransactions, u, { query: {} })).jsonBody.transactions;
  const by = (party, list = txs) => list.find((t) => t.counterparty === party);
  assert.equal(by('Spaarrekening').include, false);   // naar een eigen rekening: geen kosten
  assert.equal(by('Gezamenlijke rekening').include, true);
  // De gebruiker zet de privé-overboeking uit en kiest een soort bij de webwinkel; de volgende maand gaat dat vanzelf.
  await run(b.updateBankTransaction, u, { params: { id: by('Gezamenlijke rekening').id }, body: { include: false } });
  await run(b.updateBankTransaction, u, { params: { id: by('Webwinkel').id }, body: { category: 'speelgoed' } });
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2([
    'NL48KNAB0000000011;16-11-2026;EUR;Afschrijvingen;500;NL62BANK0000000012;Gezamenlijke rekening;16-11-2026;Overboeking;oktober 2026;;;;REF6;16-11-2026',
    'NL48KNAB0000000011;17-11-2026;EUR;Afschrijvingen;9,99;NL08BANK0000000014;Webwinkel;17-11-2026;iDEAL;Webwinkel 456;;;;REF7;17-11-2026']) } });
  txs = (await run(b.listBankTransactions, u, { query: { year: '2026' } })).jsonBody.transactions.filter((t) => t.date.startsWith('2026-11'));
  assert.deepEqual([by('Gezamenlijke rekening', txs).include, by('Webwinkel', txs).include, by('Webwinkel', txs).category], [false, true, 'speelgoed']);
  // Privé-opname als soort: wordt ook geleerd; kan niet bij een kostenpost horen.
  const gez = by('Gezamenlijke rekening', txs);
  await run(b.updateBankTransaction, u, { params: { id: gez.id }, body: { include: true, category: 'prive' } });
  const cost = (await run(require('../src/costs').createCost, u, { body: { date: '2026-11-16', amount: 500, category: 'overig', description: 'x' } })).jsonBody;
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: gez.id }, body: { costId: cost.id } }), (e) => e.status === 400 && /privé-opname/i.test(e.message));
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: gez.id }, body: { category: 'loon' } }), { status: 400 });
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2(['NL48KNAB0000000011;16-12-2026;EUR;Afschrijvingen;450;NL62BANK0000000012;Gezamenlijke rekening;16-12-2026;Overboeking;november 2026;;;;REF8;16-12-2026']) } });
  const dec = (await run(b.listBankTransactions, u, { query: { year: '2026' } })).jsonBody.transactions.find((t) => t.date === '2026-12-16');
  assert.deepEqual([dec.category, dec.include], ['prive', true]);
  // Naar dezelfde rekening ook een vergoeding voor thuiswerk (kosten): de omschrijving bepaalt welke eerdere regel gaat voor.
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2(['NL48KNAB0000000011;17-12-2026;EUR;Afschrijvingen;59,83;NL62BANK0000000012;Gezamenlijke rekening;17-12-2026;Overboeking;thuiswerkvergoeding, telefoon en internet november 2026;;;;REF9;17-12-2026']) } });
  let list = (await run(b.listBankTransactions, u, { query: { year: '2026' } })).jsonBody.transactions;
  const verg = list.find((t) => t.date === '2026-12-17');
  assert.equal(verg.category, 'prive');   // nog niets beters geleerd: de laatste regel
  await run(b.updateBankTransaction, u, { params: { id: verg.id }, body: { category: 'vergoeding' } });
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2([
    'NL48KNAB0000000011;16-01-2027;EUR;Afschrijvingen;480;NL62BANK0000000012;Gezamenlijke rekening;16-01-2027;Overboeking;december 2026;;;;REF10;16-01-2027',
    'NL48KNAB0000000011;17-01-2027;EUR;Afschrijvingen;61,20;NL62BANK0000000012;Gezamenlijke rekening;17-01-2027;Overboeking;thuiswerkvergoeding, telefoon en internet december 2026;;;;REF11;17-01-2027']) } });
  list = (await run(b.listBankTransactions, u, { query: { year: '2027' } })).jsonBody.transactions;
  assert.deepEqual(list.map((t) => [t.date, t.category, t.include]).sort(), [['2027-01-16', 'prive', true], ['2027-01-17', 'vergoeding', true]]);
});

test('bon vooraf: een nieuwe afschrijving wordt vanzelf aan de kostenpost met hetzelfde bedrag en een passende datum gekoppeld', async () => {
  const u = beheerder('bankbon');
  const acc = (await run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'gemengd', iban: 'NL48KNAB0000000011' } })).jsonBody;
  const cost = (body) => run(c.createCost, u, { body: { category: 'cadeaus', description: 'Bon', ...body } }).then((r) => r.jsonBody);
  const bon = await cost({ date: '2026-11-02', amount: 23.5, category: 'speelgoed' });
  const tweede = await cost({ date: '2026-11-04', amount: 23.5 });
  const telaat = await cost({ date: '2026-10-01', amount: 12 });   // meer dan 14 dagen voor de afschrijving
  const r = (await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2([
    'NL48KNAB0000000011;03-11-2026;EUR;Afschrijvingen;23,50; ;Winkel 1;03-11-2026;Betaalautomaat;Pas 1;;;;B1;03-11-2026',
    'NL48KNAB0000000011;05-11-2026;EUR;Afschrijvingen;23,50; ;Winkel 2;05-11-2026;Betaalautomaat;Pas 2;;;;B2;05-11-2026',
    'NL48KNAB0000000011;20-10-2026;EUR;Afschrijvingen;12; ;Winkel 3;20-10-2026;Betaalautomaat;Pas 3;;;;B3;20-10-2026',
    'NL48KNAB0000000011;06-11-2026;EUR;Afschrijvingen;23,50; ;Winkel 4;06-11-2026;Betaalautomaat;Pas 4;;;;B4;06-11-2026']) } })).jsonBody;
  assert.equal(r.matched, 2);
  const txs = (await run(b.listBankTransactions, u, { query: {} })).jsonBody.transactions, by = (p) => txs.find((t) => t.counterparty === p);
  assert.deepEqual([by('Winkel 1').costId, by('Winkel 1').category, by('Winkel 1').include], [bon.id, 'speelgoed', true]);   // gemengd, maar de bon hoort bij de opvang
  assert.equal(by('Winkel 2').costId, tweede.id);
  assert.equal(by('Winkel 3').costId, null);
  assert.equal(by('Winkel 4').costId, null);   // de bonnen zijn al gekoppeld
  assert.ok(telaat.id);
  // bon ná de import: de nieuwe kostenpost wordt meteen aan de passende afschrijving gekoppeld (niet aan een regel die al gekoppeld is)
  const later = (await run(c.createCost, u, { body: { date: '2026-11-05', amount: 23.5, category: 'speelgoed', description: 'Bon later' } })).jsonBody;
  assert.equal(later.bankTx.id, by('Winkel 4').id);
  assert.equal((await run(b.listBankTransactions, u, { query: {} })).jsonBody.transactions.find((t) => t.id === by('Winkel 4').id).costId, later.id);
  const geen = (await run(c.createCost, u, { body: { date: '2026-11-05', amount: 23.5, category: 'speelgoed', description: 'Nog een' } })).jsonBody;
  assert.equal(geen.bankTx, undefined);   // alle regels van € 23,50 zijn al gekoppeld
  const los = (await run(c.createCost, u, { body: { date: '2026-10-19', amount: 12, category: 'overig', description: 'Los', linkBank: false } })).jsonBody;
  assert.equal(los.bankTx, undefined);   // bon achteraf: de app koppelt zelf aan de gekozen regel
  // geen bon nodig: zetten, controleren en leren voor de volgende afschrijving bij dezelfde tegenpartij
  const w3 = by('Winkel 3');
  assert.equal((await run(b.updateBankTransaction, u, { params: { id: w3.id }, body: { noBon: true } })).jsonBody.noBon, true);
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: w3.id }, body: { noBon: 'ja' } }), { status: 400 });
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2(['NL48KNAB0000000011;20-11-2026;EUR;Afschrijvingen;12; ;Winkel 3;20-11-2026;Betaalautomaat;Pas 5;;;;B5;20-11-2026']) } });
  assert.equal((await run(b.listBankTransactions, u, { query: {} })).jsonBody.transactions.find((t) => t.date === '2026-11-20').noBon, true);
});

test('privé betaalde bonnen (voorgeschoten) verrekenen met een overboeking', async () => {
  const u = beheerder('bankpriv');
  const acc = (await run(b.createBankAccount, u, { body: { name: 'Knab', kind: 'zakelijk', iban: 'NL48KNAB0000000011' } })).jsonBody;
  const cost = (body) => run(c.createCost, u, { body: { category: 'speelgoed', description: 'Bon', ...body } }).then((r) => r.jsonBody);
  await run(b.importBank, u, { body: { accountId: acc.id, content: KNAB2([
    'NL48KNAB0000000011;03-11-2026;EUR;Afschrijvingen;12,50; ;Winkel;03-11-2026;Betaalautomaat;Pas;;;;P1;03-11-2026',
    'NL48KNAB0000000011;20-11-2026;EUR;Afschrijvingen;20; ;Eigen privérekening;20-11-2026;Overboeking;voorgeschoten bonnen;;;;P2;20-11-2026']) } });
  const txs = async () => (await run(b.listBankTransactions, u, { query: {} })).jsonBody.transactions;
  const tx = async (p) => (await txs()).find((t) => t.counterparty === p);
  // een privé betaalde bon wordt niet aan de zakelijke afschrijving van hetzelfde bedrag gekoppeld
  const a = await cost({ date: '2026-11-02', amount: 12.5, privatePaid: true });
  assert.deepEqual([a.privatePaid, a.bankTx], [true, undefined]);
  assert.equal((await tx('Winkel')).costId, null);
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: (await tx('Winkel')).id }, body: { costId: a.id } }), (e) => e.status === 400 && /Verrekening/.test(e.message));
  const bb = await cost({ date: '2026-11-10', amount: 7.5, privatePaid: true });
  const gewoon = await cost({ date: '2026-11-10', amount: 1, description: 'Gewoon', linkBank: false });
  const terug = (await tx('Eigen privérekening')).id;
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: terug }, body: { settles: [gewoon.id] } }), (e) => e.status === 400 && /privé betaald/.test(e.message));
  const big = await cost({ date: '2026-11-11', amount: 5, privatePaid: true });
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: terug }, body: { settles: [a.id, bb.id, big.id] } }), (e) => e.status === 400 && /meer dan de overboeking/.test(e.message));
  const s = (await run(b.updateBankTransaction, u, { params: { id: terug }, body: { settles: [a.id, bb.id] } })).jsonBody;
  assert.deepEqual([s.category, s.settles], ['verrekening', [a.id, bb.id]]);
  // dezelfde bon niet twee keer; een verrekende bon kan niet ineens 'niet privé' worden
  await assert.rejects(run(b.updateBankTransaction, u, { params: { id: (await tx('Winkel')).id }, body: { category: 'verrekening', settles: [a.id] } }), (e) => e.status === 400 && /al met een andere/.test(e.message));
  await assert.rejects(run(c.updateCost, u, { params: { id: a.id }, body: { date: '2026-11-02', amount: 12.5, category: 'speelgoed', description: 'Bon', privatePaid: false } }), { status: 400 });
  // bon verwijderen: valt uit de verrekening; andere soort kiezen: de bonnen staan weer open
  await run(c.deleteCost, u, { params: { id: bb.id } });
  assert.deepEqual((await tx('Eigen privérekening')).settles, [a.id]);
  assert.deepEqual((await run(b.updateBankTransaction, u, { params: { id: terug }, body: { category: 'prive' } })).jsonBody.settles, []);
  // terugkerende kosten kennen geen privé betaald (daarvoor is de vaste verdeling)
  assert.equal((await run(c.createRecurringCost, u, { body: { start: '2026-01-01', interval: 'maand', amount: 5, category: 'overig', description: 'x', privatePaid: true } })).jsonBody.privatePaid, undefined);
});
