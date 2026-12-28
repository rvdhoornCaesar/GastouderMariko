const { TableClient } = require('@azure/data-tables');
const { BlobServiceClient } = require('@azure/storage-blob');

// Azure Table Storage. De gegevens van een administratie (kinderen, uren en instellingen) staan onder de PartitionKey van die
// administratie; de eerste administratie heet 'main'. Een repo is aan precies één administratie gebonden: createRepo(verbinding, id)
// of repo.forInstance(id). Elke query en elke directe lezing gaat via die ene sleutel, dus een administratie kan niet bij de gegevens
// van een andere. De id wordt nooit uit een verzoek gehaald maar uit de ingelogde gebruiker (zie functions/api.js).
// Accounts, sessies, inlogpogingen en Microsoft-identiteiten zijn bewust gedeeld (globaal) en staan onder eigen vaste sleutels.
// Uren hebben RowKey "JJJJ-MM-DD_xxxx", zodat een maand een simpele range-query is.
// Een e-mailadres dat als RowKey kan dienen (Table Storage weigert / \\ # ? en besturingstekens).
const keySafe = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\\/#?\u0000-\u001f\u007f-\u009f]/.test(v);
const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;   // ook veilig om in een OData-filter te zetten

// instanceId null = geen administratie: alleen de gedeelde tabellen (accounts, organisaties, lidmaatschappen, ...) zijn bruikbaar en elke
// poging om kinderen, uren of instellingen te lezen faalt. Dat is de repo voor een gebruiker die alleen platformbeheer doet.
function createRepo(connectionString, instanceId = 'main', tables = {}) {
  if (instanceId !== null && (typeof instanceId !== 'string' || !INSTANCE_ID.test(instanceId))) throw new Error('Ongeldige administratie.');
  const scope = { get id() { if (instanceId === null) throw new Error('Geen administratie gekozen.'); return instanceId; } };
  const table = (name) => {
    if (!tables[name]) {
      const client = TableClient.fromConnectionString(connectionString, name, { allowInsecureConnection: /UseDevelopmentStorage|127\.0\.0\.1|localhost/.test(connectionString) });
      tables[name] = client.createTable().then(() => client);
    }
    return tables[name];
  };
  // Bestanden van de module Documenten: één container 'documenten' in hetzelfde opslagaccount, blobnaam '<administratie>/<id>'. De
  // gegevens over een document (titel, soort, kind, vervaldatum) staan in de instellingentabel (RowKey doc:<id>), zodat de back-up van de
  // tabellen en het herstel per administratie ze meenemen. De bestanden zelf vallen onder het zacht verwijderen van Blob Storage (infra).
  const container = () => {
    if (!tables.__documenten) {
      const c = BlobServiceClient.fromConnectionString(connectionString).getContainerClient('documenten');
      tables.__documenten = c.createIfNotExists().then(() => c);
    }
    return tables.__documenten;
  };
  const blobName = (id) => { if (!/^[a-z0-9]{6,20}$/.test(id)) throw new Error('Ongeldig document.'); return `${scope.id}/${id}`; };
  const collect = async (iter) => {
    const out = [];
    for await (const row of iter) out.push(row);
    return out;
  };

  const orgOf = (r) => ({ id: r.rowKey, name: r.name, status: r.status || 'active', createdAt: r.createdAt || '', deletedAt: r.deletedAt || '', ...(r.deletedBy ? { deletedBy: r.deletedBy } : {}), needsAgency: r.needsAgency === true });
  // Soorten opvang van een bureau (komma-gescheiden in de tabel); oude bureaus zonder veld doen gastouderopvang.
  const hoursSystemOf = (v) => (v === 'portabase' ? v : '');   // urensysteem van een bureau; leeg = geen (ook voor bestaande rijen)
  const agencyTypes = (v) => { const t = String(v || 'gastouder').split(',').filter((x) => x === 'gastouder' || x === 'bso'); return t.length ? t : ['gastouder']; };
  const memberOf = (r) => ({ orgId: r.partitionKey, email: r.rowKey, role: r.role, createdAt: r.createdAt || '', source: r.source || '' });

  // Tweede slot naast het filter: een rij van een andere administratie komt nooit door, wat er ook met de query gebeurt.
  const own = (rows) => {
    if (rows.some((r) => r.partitionKey !== scope.id)) throw new Error('Rij van een andere administratie gevonden.');
    return rows;
  };

  // Oudere kinderen hebben alleen 'name': dat wordt de voornaam.
  const toChild = (r) => {
    const firstName = r.firstName ?? r.name ?? '';
    const lastName = r.lastName ?? '';
    return {
      id: r.rowKey, name: [firstName, lastName].filter(Boolean).join(' '), firstName, lastName,
      birthDate: r.birthDate || null, photo: r.photo || null, parents: r.parents ? JSON.parse(r.parents) : ['', ''],
      contracts: JSON.parse(r.contracts || '[]'), holidays: JSON.parse(r.holidays || '[]'),
    };
  };
  const toEntry = (r) => ({ id: r.rowKey, date: r.rowKey.slice(0, 10), contractId: r.contractId, start: r.start, end: r.end, note: r.note });

  const listEntries = async (filter) => {
    const t = await table('entries');
    const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}'${filter}` } })));
    return rows.map(toEntry);
  };

  // Instellingen: één rij per soort, de lijst staat als JSON in 'value'.
  const getSetting = async (key, fallback = []) => {
    const t = await table('settings');
    try {
      return JSON.parse((await t.getEntity(scope.id, key)).value);
    } catch (e) {
      if (e.statusCode === 404) return fallback;
      throw e;
    }
  };
  const setSetting = async (key, list) => {
    const t = await table('settings');
    await t.upsertEntity({ partitionKey: scope.id, rowKey: key, value: JSON.stringify(list) }, 'Replace');
  };

  return {
    instanceId,
    // Dezelfde verbinding en tabelclients, gebonden aan een andere administratie.
    // Zonder id (undefined) komt er géén repo en dus ook niet stilletjes de eerste administratie; null is bewust 'geen administratie'.
    forInstance: (id) => createRepo(connectionString, id === undefined ? 'ongeldig!' : id, tables),

    // Lokale accounts (e-mailadres als sleutel), sessies (sleutel = hash van de sessiesleutel) en inlogpogingen (sleutel = hash van het e-mailadres).
    // 'role' en 'instanceId' liggen nu al vast, zodat er later rollen en meerdere gastouders (instanties) bij kunnen.
    async getAccount(email) {
      const t = await table('accounts');
      try {
        return await t.getEntity('accounts', email);
      } catch (e) {
        if (e.statusCode === 404) return null;
        throw e;
      }
    },
    async listAccounts() {
      const t = await table('accounts');
      return collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq 'accounts'` } }));
    },
    async saveAccount(a) {
      const t = await table('accounts');
      await t.upsertEntity({
        partitionKey: 'accounts', rowKey: a.email, name: a.name || '', role: a.role, instanceId: a.instanceId, platformAdmin: !!a.platformAdmin,
        passwordHash: a.passwordHash, mustChange: !!a.mustChange, createdAt: a.createdAt, lastLogin: a.lastLogin || '',
        // Tweestapsverificatie: geheim versleuteld, herstelcodes als hashes (JSON-lijst)
        totpSecret: a.totpSecret || '', totpPending: a.totpPending || '', totpLastStep: a.totpLastStep || 0, recoveryCodes: a.recoveryCodes || '[]',
      }, 'Replace');
    },
    async setAccountPlatformAdmin(email, flag) {
      await (await table('accounts')).updateEntity({ partitionKey: 'accounts', rowKey: email, platformAdmin: !!flag }, 'Merge');
    },
    async deleteAccount(email) {
      try { await (await table('accounts')).deleteEntity('accounts', email); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    async createSession(hash, s) {
      await (await table('sessions')).upsertEntity({ partitionKey: 'sessions', rowKey: hash, email: s.email, createdAt: s.createdAt, expiresAt: s.expiresAt }, 'Replace');
    },
    async getSession(hash) {
      try { return await (await table('sessions')).getEntity('sessions', hash); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async deleteSession(hash) {
      try { await (await table('sessions')).deleteEntity('sessions', hash); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    async deleteSessionsOf(email, exceptHash) {
      const t = await table('sessions');
      for (const s of await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq 'sessions' and email eq '${email.replace(/'/g, "''")}'` } }))) {
        if (s.rowKey !== exceptHash) await t.deleteEntity('sessions', s.rowKey);
      }
    },
    async purgeExpiredSessions(nowIso) {
      const t = await table('sessions');
      for (const s of await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq 'sessions' and expiresAt lt '${nowIso}'` } }))) await t.deleteEntity('sessions', s.rowKey);
    },
    async getThrottle(key) {
      try { return await (await table('throttle')).getEntity('throttle', key); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setThrottle(key, v) {
      await (await table('throttle')).upsertEntity({ partitionKey: 'throttle', rowKey: key, count: v.count, lockedUntil: v.lockedUntil || '' }, 'Replace');
    },
    async clearThrottle(key) {
      try { await (await table('throttle')).deleteEntity('throttle', key); } catch (e) { if (e.statusCode !== 404) throw e; }
    },

    // Wachtwoord vergeten: resetcodes (alleen de hash, kort geldig) en een teller per adres tegen te veel aanvragen. In de tabel throttle,
    // net als de inlogpogingen: kortlevend en niet in de back-ups.
    async saveResetToken(hash, { email, expiresAt, kind = 'reset' }) {
      await (await table('throttle')).upsertEntity({ partitionKey: 'pwreset', rowKey: hash, email, expiresAt, kind }, 'Replace');
    },
    async getResetToken(hash) {
      try { const r = await (await table('throttle')).getEntity('pwreset', hash); return { email: r.email, expiresAt: r.expiresAt, kind: r.kind || 'reset' }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async deleteResetTokensOf(email) {
      const t = await table('throttle');
      for (const r of await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq 'pwreset'` } }))) if (r.email === email) await t.deleteEntity('pwreset', r.rowKey);
    },

    // Microsoft-identiteiten: gehasht userId van Static Web Apps -> e-mailadres (zie auth.js, voor als het adres afgeschermd binnenkomt).
    async getIdentity(key) {
      try { return (await (await table('identities')).getEntity('identities', key)).email; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setIdentity(key, email) {
      await (await table('identities')).upsertEntity({ partitionKey: 'identities', rowKey: key, email }, 'Replace');
    },
    // Voorkeuren van een persoon (nu: het thema), per e-mailadres en dus los van de organisatie. Zelfde tabel als de identiteiten, eigen PartitionKey.
    async getUserPrefs(email) {
      const key = String(email || '').toLowerCase();
      if (!keySafe(key)) return {};
      try { return JSON.parse((await (await table('identities')).getEntity('prefs', key)).value); } catch (e) { if (e.statusCode === 404) return {}; throw e; }
    },
    async setUserPrefs(email, prefs) {
      const key = String(email || '').toLowerCase();
      if (!keySafe(key)) throw new Error('Ongeldig adres.');
      await (await table('identities')).upsertEntity({ partitionKey: 'prefs', rowKey: key, value: JSON.stringify(prefs) }, 'Replace');
    },

    // Organisaties (administraties) en lidmaatschappen: wie bij welke organisatie hoort en met welke rol. Gedeeld, niet per administratie.
    // Een lidmaatschap staat onder PartitionKey = id van de organisatie en RowKey = e-mailadres.
    async getOrganisation(id) {
      try { return orgOf(await (await table('organisations')).getEntity('organisations', id)); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async listOrganisations() {
      return (await collect((await table('organisations')).listEntities({ queryOptions: { filter: `PartitionKey eq 'organisations'` } }))).map(orgOf)
        .sort((a, b) => a.name.localeCompare(b.name, 'nl') || a.id.localeCompare(b.id));
    },
    async saveOrganisation(o) {
      if (!INSTANCE_ID.test(o.id)) throw new Error('Ongeldige administratie.');
      await (await table('organisations')).upsertEntity({ partitionKey: 'organisations', rowKey: o.id, name: o.name, status: o.status || 'active', createdAt: o.createdAt || '', deletedAt: o.deletedAt || '', deletedBy: o.deletedBy || '', needsAgency: o.needsAgency === true }, 'Replace');
    },
    async deleteOrganisation(id) {
      if (!INSTANCE_ID.test(id)) return;
      try { await (await table('organisations')).deleteEntity('organisations', id); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    // Prijzen en plannen (zie billing.js): standaardprijzen onder PartitionKey 'platform', het plan van een organisatie (modules en
    // prijsafspraken) onder PartitionKey 'plans' met de id van de organisatie. Los van de organisatierij, zodat die niet verandert.
    async getPricing() {
      try { return JSON.parse((await (await table('organisations')).getEntity('platform', 'pricing')).value); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setPricing(p) {
      await (await table('organisations')).upsertEntity({ partitionKey: 'platform', rowKey: 'pricing', value: JSON.stringify(p) }, 'Replace');
    },
    async getPlan(orgId) {
      if (!INSTANCE_ID.test(orgId)) return null;
      try { return JSON.parse((await (await table('organisations')).getEntity('plans', orgId)).value); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setPlan(orgId, plan) {
      if (!INSTANCE_ID.test(orgId)) throw new Error('Ongeldige administratie.');
      await (await table('organisations')).upsertEntity({ partitionKey: 'plans', rowKey: orgId, value: JSON.stringify(plan) }, 'Replace');
    },
    async deletePlan(orgId) {
      if (!INSTANCE_ID.test(orgId)) return;
      try { await (await table('organisations')).deleteEntity('plans', orgId); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    // Mailadressen voor facturen (zie inbound.js): RowKey = het deel vóór de @, met de organisatie. Een adres dat niet meer actief is blijft
    // staan, zodat het nooit naar een andere organisatie gaat.
    async getMailAlias(alias) {
      if (!keySafe(alias)) return null;
      try { const r = await (await table('organisations')).getEntity('mailaliases', alias); return { alias: r.rowKey, orgId: r.orgId, active: r.active === true }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async listMailAliases() {
      return (await collect((await table('organisations')).listEntities({ queryOptions: { filter: `PartitionKey eq 'mailaliases'` } }))).map((r) => ({ alias: r.rowKey, orgId: r.orgId, active: r.active === true }));
    },
    async saveMailAlias({ alias, orgId, active }) {
      if (!keySafe(alias) || !INSTANCE_ID.test(orgId)) throw new Error('Ongeldig mailadres.');
      await (await table('organisations')).upsertEntity({ partitionKey: 'mailaliases', rowKey: alias, orgId, active: !!active }, 'Replace');
    },
    // Legt een adres vast voor een organisatie; false als het al van een andere is. createEntity, zodat twee tegelijk nooit allebei lukken.
    async claimMailAlias(alias, orgId) {
      if (!keySafe(alias) || !INSTANCE_ID.test(orgId)) throw new Error('Ongeldig mailadres.');
      try { await (await table('organisations')).createEntity({ partitionKey: 'mailaliases', rowKey: alias, orgId, active: true }); return true; } catch (e) { if (e.statusCode !== 409) throw e; }
      const cur = await this.getMailAlias(alias);
      if (!cur || cur.orgId !== orgId) return false;
      if (!cur.active) await this.saveMailAlias({ alias, orgId, active: true });
      return true;
    },
    async deleteMailAliasesOf(orgId) {
      for (const a of await this.listMailAliases()) if (a.orgId === orgId) await (await table('organisations')).deleteEntity('mailaliases', a.alias);
    },
    // Gastouderbureaus: één gedeelde lijst voor alle administraties (beheerd door platformbeheerders), in dezelfde tabel als de organisaties maar
    // onder een eigen PartitionKey. Een bureau wordt nooit verwijderd, alleen op niet-actief gezet, zodat contracten ernaar kunnen blijven verwijzen.
    async listAgencies() {
      return (await collect((await table('organisations')).listEntities({ queryOptions: { filter: `PartitionKey eq 'agencies'` } })))
        .map((r) => ({ id: r.rowKey, name: r.name, active: r.active !== false, types: agencyTypes(r.types), hoursSystem: hoursSystemOf(r.hoursSystem), hoursUrl: typeof r.hoursUrl === 'string' ? r.hoursUrl : '' }))
        .sort((a, b) => a.name.localeCompare(b.name, 'nl') || a.id.localeCompare(b.id));
    },
    async saveAgency(a) {
      if (!/^[a-z0-9]{6,20}$/.test(a.id)) throw new Error('Ongeldig bureau.');
      await (await table('organisations')).upsertEntity({ partitionKey: 'agencies', rowKey: a.id, name: a.name, active: a.active !== false, types: agencyTypes(a.types).join(','), hoursSystem: hoursSystemOf(a.hoursSystem), hoursUrl: a.hoursUrl || '' }, 'Replace');
    },
    async getMembership(orgId, email) {
      if (!INSTANCE_ID.test(orgId) || !keySafe(email)) return null;
      try { return memberOf(await (await table('memberships')).getEntity(orgId, email)); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async listMembersOf(orgId) {
      if (!INSTANCE_ID.test(orgId)) return [];
      return (await collect((await table('memberships')).listEntities({ queryOptions: { filter: `PartitionKey eq '${orgId}'` } }))).map(memberOf).sort((a, b) => a.email.localeCompare(b.email));
    },
    async listMembershipsOf(email) {
      if (!keySafe(email)) return [];
      return (await collect((await table('memberships')).listEntities({ queryOptions: { filter: `RowKey eq '${email.replace(/'/g, "''")}'` } }))).map(memberOf);
    },
    async saveMembership(m) {
      if (!INSTANCE_ID.test(m.orgId) || !keySafe(m.email)) throw new Error('Ongeldig lidmaatschap.');
      await (await table('memberships')).upsertEntity({ partitionKey: m.orgId, rowKey: m.email, role: m.role, createdAt: m.createdAt || '', source: m.source || '' }, 'Replace');
    },
    async deleteMembership(orgId, email) {
      if (!INSTANCE_ID.test(orgId) || !keySafe(email)) return;
      try { await (await table('memberships')).deleteEntity(orgId, email); } catch (e) { if (e.statusCode !== 404) throw e; }
    },

    getUsers: () => getSetting('users'),
    setUsers: (list) => setSetting('users', list),
    getRates: () => getSetting('rates'),
    setRates: (list) => setSetting('rates', list),
    getStartDate: () => getSetting('startDate', null),
    setStartDate: (d) => setSetting('startDate', d),
    // Status van de uren per kind per maand (geen status = geen rij): 'ingediend' of 'betaald', met wie en wanneer. Eén rij per kind en maand in de
    // instellingentabel (RowKey ms:<kind>:<maand>), zodat het met de jaren niet in één rij hoeft te passen.
    async listMonthStatuses() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'ms:' and RowKey lt 'ms;'` } })));
      return rows.map((r) => { const [, childId, month] = r.rowKey.split(':'); return { childId, month, ...JSON.parse(r.value) }; });
    },
    async setMonthStatus(childId, month, status, by, at) {
      const t = await table('settings'), rowKey = `ms:${childId}:${month}`;
      if (status === 'geen') { try { await t.deleteEntity(scope.id, rowKey); } catch (e) { if (e.statusCode !== 404) throw e; } return; }
      await t.upsertEntity({ partitionKey: scope.id, rowKey, value: JSON.stringify({ status, by, at }) }, 'Replace');
    },
    // 0-registratie per kind per maand: bewust 0 uren (lopend contract zonder opvang; de ouders betalen alleen de bureaukosten). Eén rij per
    // kind en maand (RowKey zr:<kind>:<maand>), met wie en wanneer; geen rij = geen 0-registratie. Los van de status (ms:), zodat die blijft.
    async listZeroRegs() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'zr:' and RowKey lt 'zr;'` } })));
      return rows.map((r) => { const [, childId, month] = r.rowKey.split(':'); return { childId, month, ...JSON.parse(r.value) }; });
    },
    async setZeroReg(childId, month, on, by, at) {
      const t = await table('settings'), rowKey = `zr:${childId}:${month}`;
      if (!on) { try { await t.deleteEntity(scope.id, rowKey); } catch (e) { if (e.statusCode !== 404) throw e; } return; }
      await t.upsertEntity({ partitionKey: scope.id, rowKey, value: JSON.stringify({ by, at }) }, 'Replace');
    },
    // Feestdagen: welke soorten als gesloten gelden (null = de standaardlijst) en de datums waarop je ondanks een feestdag open bent.
    getHolidays: () => getSetting('holidays', null),
    setHolidays: (v) => setSetting('holidays', v),
    // Inloggegevens voor het urensysteem per bureau; het wachtwoord staat versleuteld (zie hours-logins.js).
    getHoursLogins: () => getSetting('hoursLogins'),
    setHoursLogins: (list) => setSetting('hoursLogins', list),
    getAgencyIds: () => getSetting('agencyIds'),
    setAgencyIds: (list) => setSetting('agencyIds', list),
    // Aansluitingen bij gastouderbureaus met periodes. Bestaande gegevens (alleen een lijst bureaus) tellen als aansluiting zonder begin en einde.
    async getAgencyLinks() {
      const links = await getSetting('agencyLinks', null);
      return links || (await getSetting('agencyIds')).map((agencyId) => ({ agencyId, from: null, to: null }));
    },
    setAgencyLinks: (list) => setSetting('agencyLinks', list),
    // Soorten opvang die de gastouder zelf heeft gekozen (null = nog niet gekozen: dan gelden alle soorten van haar bureaus) en de tarieven per bureau.
    getCareTypes: () => getSetting('careTypes', null),
    setCareTypes: (list) => setSetting('careTypes', list),
    getAgencyRates: () => getSetting('agencyRates'),
    setAgencyRates: (list) => setSetting('agencyRates', list),
    getSickDays: () => getSetting('sickDays'),
    setSickDays: (list) => setSetting('sickDays', list),
    getVacations: () => getSetting('vacations'),
    setVacations: (list) => setSetting('vacations', list),
    getOwnChildren: () => getSetting('ownChildren'),
    setOwnChildren: (list) => setSetting('ownChildren', list),
    getOpening: () => getSetting('opening', null),
    setOpening: (o) => setSetting('opening', o),

    async listChildren() {
      const t = await table('children');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}'` } })));
      return rows.map(toChild).sort((a, b) => a.name.localeCompare(b.name, 'nl'));
    },
    async getChild(id) {
      const t = await table('children');
      try {
        return toChild(await t.getEntity(scope.id, id));
      } catch (e) {
        if (e.statusCode === 404) return null;
        throw e;
      }
    },
    async saveChild(child) {
      const t = await table('children');
      await t.upsertEntity({
        partitionKey: scope.id, rowKey: child.id, name: child.name, firstName: child.firstName, lastName: child.lastName,
        birthDate: child.birthDate || '', photo: child.photo || '', parents: JSON.stringify(child.parents),
        contracts: JSON.stringify(child.contracts), holidays: JSON.stringify(child.holidays),
      }, 'Replace');
    },
    async deleteChild(id) {
      await (await table('children')).deleteEntity(scope.id, id);
    },
    // '-' en '.' liggen naast elkaar in ASCII, dus dit selecteert precies één maand.
    listEntriesOfMonth(month) {
      return listEntries(` and RowKey ge '${month}-' and RowKey lt '${month}.'`);
    },
    async saveEntry(e) {
      const t = await table('entries');
      await t.upsertEntity({ partitionKey: scope.id, rowKey: e.id, contractId: e.contractId, start: e.start, end: e.end, note: e.note }, 'Replace');
    },
    async getEntry(id) {
      try { return toEntry(await (await table('entries')).getEntity(scope.id, id)); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async deleteEntry(id) {
      await (await table('entries')).deleteEntity(scope.id, id);
    },
    // Datum van de eerste registratie van deze administratie (of null): de rijen staan op volgorde van RowKey, dus de eerste pagina van 1 is de oudste.
    async firstEntryDate() {
      const t = await table('entries');
      const page = await t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}'` } }).byPage({ maxPageSize: 1 }).next();
      const first = page.value && own(page.value).map(toEntry)[0];
      return first ? first.date : null;
    },
    // Alle uren van deze administratie (voor een export).
    listAllEntries() {
      return listEntries('');
    },
    // Verwijdert alle gegevens van deze administratie (kinderen, uren, instellingen) en niets van een andere. Onomkeerbaar, behalve via een back-up.
    async purgeInstanceData() {
      const counts = {};
      for (const name of ['children', 'entries', 'settings']) {
        const t = await table(name);
        const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}'` } })));
        for (const r of rows) await t.deleteEntity(r.partitionKey, r.rowKey);
        counts[name] = rows.length;
      }
      // Bestanden van de module Documenten (alleen onder het eigen voorvoegsel '<administratie>/').
      const c = await container();
      let files = 0;
      for await (const b of c.listBlobsFlat({ prefix: `${scope.id}/` })) { if (b.name.startsWith(`${scope.id}/`)) { await c.deleteBlob(b.name); files++; } }
      counts.documents = files;
      return counts;
    },
    // Kosten (module Financieel plus): één rij per kostenpost in de instellingentabel (RowKey cost:<id>).
    async listCosts() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'cost:' and RowKey lt 'cost;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(5), ...JSON.parse(r.value) }));
    },
    async getCost(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return null;
      try { return { id, ...JSON.parse((await (await table('settings')).getEntity(scope.id, `cost:${id}`)).value) }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async saveCost(cost) {
      const { id, ...rest } = cost;
      if (!/^[a-z0-9]{6,20}$/.test(id)) throw new Error('Ongeldige kostenpost.');
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `cost:${id}`, value: JSON.stringify(rest) }, 'Replace');
    },
    async deleteCost(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return;
      try { await (await table('settings')).deleteEntity(scope.id, `cost:${id}`); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    // Terugkerende kosten (module Financieel plus): één rij per afspraak (RowKey rcost:<id>).
    async listRecurringCosts() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'rcost:' and RowKey lt 'rcost;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(6), ...JSON.parse(r.value) }));
    },
    async getRecurringCost(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return null;
      try { return { id, ...JSON.parse((await (await table('settings')).getEntity(scope.id, `rcost:${id}`)).value) }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async saveRecurringCost(r) {
      const { id, ...rest } = r;
      if (!/^[a-z0-9]{6,20}$/.test(id)) throw new Error('Ongeldige kostenpost.');
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `rcost:${id}`, value: JSON.stringify(rest) }, 'Replace');
    },
    async deleteRecurringCost(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return;
      try { await (await table('settings')).deleteEntity(scope.id, `rcost:${id}`); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    // Bankrekeningen en bankregels (module Financieel plus): rekening bank:<id>, regel btx:<id> (id = 16 hexadecimale tekens).
    async listBankAccounts() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'bank:' and RowKey lt 'bank;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(5), ...JSON.parse(r.value) }));
    },
    async getBankAccount(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return null;
      try { return { id, ...JSON.parse((await (await table('settings')).getEntity(scope.id, `bank:${id}`)).value) }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async saveBankAccount(a) {
      const { id, ...rest } = a;
      if (!/^[a-z0-9]{6,20}$/.test(id)) throw new Error('Ongeldige rekening.');
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `bank:${id}`, value: JSON.stringify(rest) }, 'Replace');
    },
    async deleteBankAccount(id) {
      if (!/^[a-z0-9]{6,20}$/.test(id)) return;
      try { await (await table('settings')).deleteEntity(scope.id, `bank:${id}`); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    async listBankTx() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'btx:' and RowKey lt 'btx;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(4), ...JSON.parse(r.value) }));
    },
    async getBankTx(id) {
      if (!/^[a-f0-9]{16}$/.test(id)) return null;
      try { return { id, ...JSON.parse((await (await table('settings')).getEntity(scope.id, `btx:${id}`)).value) }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    // In groepen van 100 (één batch per groep; alles staat in dezelfde partitie).
    async saveBankTxs(list) {
      const t = await table('settings');
      for (let i = 0; i < list.length; i += 100) {
        await t.submitTransaction(list.slice(i, i + 100).map(({ id, ...rest }) => {
          if (!/^[a-f0-9]{16}$/.test(id)) throw new Error('Ongeldige bankregel.');
          return ['upsert', { partitionKey: scope.id, rowKey: `btx:${id}`, value: JSON.stringify(rest) }, 'Replace'];
        }));
      }
    },
    async deleteBankTxs(ids) {
      const t = await table('settings');
      for (const id of ids) {
        if (!/^[a-f0-9]{16}$/.test(id)) continue;
        try { await t.deleteEntity(scope.id, `btx:${id}`); } catch (e) { if (e.statusCode !== 404) throw e; }
      }
    },
    // Uitbetalingen uit Portabase (module Financieel plus): pp:<bureau>:<betalingsnummer>, plus de voortgang van het ophalen in ppsync:<bureau>.
    async listPayouts() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'pp:' and RowKey lt 'pp;'` } })));
      return rows.map((r) => JSON.parse(r.value));
    },
    async savePayouts(list) {
      const t = await table('settings');
      for (let i = 0; i < list.length; i += 100) {
        await t.submitTransaction(list.slice(i, i + 100).map((p) => {
          if (!/^[a-z0-9]{6,20}$/.test(p.agencyId) || !/^[A-Z]{1,3}\d{2}\.\d{3,7}$/.test(p.number)) throw new Error('Ongeldige uitbetaling.');
          return ['upsert', { partitionKey: scope.id, rowKey: `pp:${p.agencyId}:${p.number}`, value: JSON.stringify(p) }, 'Replace'];
        }));
      }
    },
    // Wat er van /downloads in Portabase al is opgehaald: pdl:<bureau> met per item het document en de versie.
    async getDownloadSync(agencyId) {
      try { return JSON.parse((await (await table('settings')).getEntity(scope.id, `pdl:${agencyId}`)).value); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setDownloadSync(agencyId, value) {
      if (!/^[a-z0-9]{6,20}$/.test(agencyId)) throw new Error('Ongeldig bureau.');
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `pdl:${agencyId}`, value: JSON.stringify(value) }, 'Replace');
    },
    // Eigen soorten kosten en aanpassingen van de standaardsoorten (zie costs.js): één rij costcats.
    async getCostCategories() {
      try { return JSON.parse((await (await table('settings')).getEntity(scope.id, 'costcats')).value); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setCostCategories(value) {
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: 'costcats', value: JSON.stringify(value) }, 'Replace');
    },
    async getPayoutSync(agencyId) {
      try { return JSON.parse((await (await table('settings')).getEntity(scope.id, `ppsync:${agencyId}`)).value); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async setPayoutSync(agencyId, value) {
      if (!/^[a-z0-9]{6,20}$/.test(agencyId)) throw new Error('Ongeldig bureau.');
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `ppsync:${agencyId}`, value: JSON.stringify(value) }, 'Replace');
    },
    // Documenten (module): gegevens in de instellingentabel, het bestand in Blob Storage.
    async listDocuments() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'doc:' and RowKey lt 'doc;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(4), ...JSON.parse(r.value) }));
    },
    async getDocument(id) {
      const t = await table('settings');
      try { return { id, ...JSON.parse((await t.getEntity(scope.id, `doc:${blobName(id).split('/')[1]}`)).value) }; } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async saveDocument(doc) {
      const { id, ...rest } = doc;
      blobName(id);
      await (await table('settings')).upsertEntity({ partitionKey: scope.id, rowKey: `doc:${id}`, value: JSON.stringify(rest) }, 'Replace');
    },
    async deleteDocument(id) {
      try { await (await table('settings')).deleteEntity(scope.id, `doc:${blobName(id).split('/')[1]}`); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    async putDocumentFile(id, buffer, contentType) {
      await (await container()).getBlockBlobClient(blobName(id)).uploadData(buffer, { blobHTTPHeaders: { blobContentType: contentType } });
    },
    async getDocumentFile(id) {
      try { return await (await container()).getBlockBlobClient(blobName(id)).downloadToBuffer(); } catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async deleteDocumentFile(id) {
      await (await container()).getBlockBlobClient(blobName(id)).deleteIfExists();
    },
    // Binnengekomen facturen per mail (zie inbound.js): gegevens in inbox:<id>, het bestand in Blob Storage onder dezelfde id als een document.
    // inmail:<hash> onthoudt welke mails al zijn verwerkt. Extra afzenders en geweigerde mails staan elk in één rij.
    async listInbox() {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'inbox:' and RowKey lt 'inbox;'` } })));
      return rows.map((r) => ({ id: r.rowKey.slice(6), ...JSON.parse(r.value) })).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    },
    async getInboxItem(id) {
      blobName(id);
      const v = await getSetting(`inbox:${id}`, null);
      return v && { id, ...v };
    },
    async deleteInboxItem(id) {
      blobName(id);
      try { await (await table('settings')).deleteEntity(scope.id, `inbox:${id}`); } catch (e) { if (e.statusCode !== 404) throw e; }
    },
    async saveInboxItem({ id, ...rest }) {
      blobName(id);
      await setSetting(`inbox:${id}`, rest);
    },
    hasInboundMail: async (key) => (await getSetting(`inmail:${key}`, null)) !== null,
    markInboundMail: (key, at) => setSetting(`inmail:${key}`, { at }),
    async pruneInboundMail(before) {
      const t = await table('settings');
      const rows = own(await collect(t.listEntities({ queryOptions: { filter: `PartitionKey eq '${scope.id}' and RowKey ge 'inmail:' and RowKey lt 'inmail;'` } })));
      for (const r of rows) if (JSON.parse(r.value).at < before) await t.deleteEntity(scope.id, r.rowKey);
    },
    getMailSenders: () => getSetting('mailSenders'),
    setMailSenders: (list) => setSetting('mailSenders', list),
    getRejectedMail: () => getSetting('mailRejected'),
    setRejectedMail: (list) => setSetting('mailRejected', list),
    async countEntriesOfContracts(contractIds) {
      const ids = new Set(contractIds);
      return (await listEntries('')).filter((e) => ids.has(e.contractId)).length;
    },
    // Zet uren op een ander contract (target: Map van oud naar nieuw contract). Alleen het contract verandert (Merge); een intussen verwijderde registratie blijft weg.
    async moveEntries(target) {
      return this.moveEntriesById(new Map((await listEntries('')).filter((e) => target.has(e.contractId)).map((e) => [e.id, target.get(e.contractId)])));
    },
    // Hetzelfde per registratie (moves: Map van registratie naar nieuw contract).
    async moveEntriesById(moves) {
      const t = await table('entries');
      const list = [...moves];
      const move = async ([id, contractId]) => {
        try { await t.updateEntity({ partitionKey: scope.id, rowKey: id, contractId }, 'Merge'); return 1; } catch (err) { if (err.statusCode === 404) return 0; throw err; }
      };
      let moved = 0;
      for (let i = 0; i < list.length; i += 20) moved += (await Promise.all(list.slice(i, i + 20).map(move))).reduce((s, n) => s + n, 0);
      return moved;
    },
    async deleteEntriesOfContracts(contractIds) {
      const t = await table('entries');
      const ids = new Set(contractIds);
      for (const e of await listEntries('')) if (ids.has(e.contractId)) await t.deleteEntity(scope.id, e.id);
    },
  };
}

module.exports = { createRepo, keySafe };
