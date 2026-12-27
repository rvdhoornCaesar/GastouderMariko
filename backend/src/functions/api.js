const { app } = require('@azure/functions');
const { authorizeMicrosoft, authorizeSession } = require('../auth');
const { HttpError } = require('../errors');
const { createRepo } = require('../repo');
const handlers = { ...require('../handlers'), ...require('../admin-handlers'), ...require('../documents'), ...require('../costs'), ...require('../bank'), ...require('../receipts'), ...require('../inbound'), ...require('../inbox') };
const { ensureSeeded } = require('../organisations');

let repo;
const getRepo = () => (repo ||= createRepo(process.env.TABLES_CONNECTION || process.env.AzureWebJobsStorage));

// Elke route bestaat in twee varianten, omdat er twee manieren van inloggen zijn:
//   /api/<pad>     lokaal account (sessiecookie). Openbaar bereikbaar; de functie controleert de sessie.
//                  x-ms-client-principal wordt hier genegeerd: die header kan op een openbare route door iedereen worden meegestuurd.
//   /api/ms/<pad>  Microsoft-login. Static Web Apps dwingt hier inloggen af (zie staticwebapp.config.json) en zet de header.
// auth: 'both' (beide), 'session' (alleen lokaal), 'ms' (alleen Microsoft), 'public' (geen login nodig: inloggen en uitloggen).
function route(name, methods, path, handler, { auth = 'both', allowMustChange = false } = {}) {
  const register = (fnName, routePath, mode) => app.http(fnName, {
    methods,
    route: routePath,
    authLevel: 'anonymous', // toegang loopt via Static Web Apps (Microsoft) of via onze eigen sessiecontrole
    handler: async (request, context) => {
      try {
        const db = getRepo();
        await ensureSeeded(db, process.env);   // eerste keer na de overstap naar organisaties: lidmaatschappen vullen uit de oude gegevens (daarna niets meer)
        const unsafe = !['GET', 'HEAD'].includes(request.method);
        let user = null;
        if (mode === 'ms') user = await authorizeMicrosoft(request.headers, db);
        else if (mode === 'session') user = await authorizeSession(request.headers, request.method, db, new Date(), process.env);
        else if (unsafe && !request.headers.get('x-requested-with')) throw new HttpError(403, 'Ongeldig verzoek.');
        if (user && user.mustChange && !allowMustChange) throw new HttpError(403, 'Je moet eerst je wachtwoord wijzigen.', { code: 'password_change_required' });
        let body;
        if (['POST', 'PUT'].includes(request.method)) {
          const text = await request.text();
          if (text.trim()) {
            try { body = JSON.parse(text); } catch { throw new HttpError(400, 'Ongeldige JSON.'); }
          }
        }
        // Vanaf hier ziet de handler alleen nog de gegevens van de actieve organisatie van de ingelogde gebruiker. Heeft die er geen (alleen
        // platformbeheer), dan is de repo zonder administratie: gedeelde tabellen wel, kinderen, uren en instellingen nooit.
        let scoped = db;
        if (user) {
          try { scoped = db.forInstance(user.instanceId === undefined ? undefined : user.instanceId); } catch { throw new HttpError(403, 'Geen toegang.'); }
        }
        return await handler({ user, repo: scoped, env: process.env, params: request.params, query: Object.fromEntries(request.query), body, headers: request.headers });
      } catch (e) {
        // Geweigerde toegang loggen we (naar Application Insights) om problemen met inloggen te kunnen vinden.
        if (e instanceof HttpError && [401, 403, 429].includes(e.status)) context.warn(`${e.status} ${request.method} ${new URL(request.url).pathname}: ${e.message} ${JSON.stringify(e.extra || {})}`);
        if (e instanceof HttpError) return { status: e.status, jsonBody: { error: e.message, ...e.extra } };
        context.error(e);
        return { status: 500, jsonBody: { error: 'Er ging iets mis.' } };
      }
    },
  });
  if (auth === 'both' || auth === 'session') register(name, path, 'session');
  if (auth === 'public') register(name, path, 'public');
  if (auth === 'both' || auth === 'ms') register(`${name}Ms`, `ms/${path}`, 'ms');
}

route('listChildren', ['GET'], 'children', handlers.listChildren);
route('createChild', ['POST'], 'children', handlers.createChild);
route('updateChild', ['PUT'], 'children/{id}', handlers.updateChild);
route('mergeContracts', ['POST'], 'children/{id}/merge-contracts', handlers.mergeContracts);
route('deleteChild', ['DELETE'], 'children/{id}', handlers.deleteChild);
route('listEntries', ['GET'], 'entries', handlers.listEntries);
route('createEntry', ['POST'], 'entries', handlers.createEntry);
route('createEntries', ['POST'], 'entries-batch', handlers.createEntries);
route('updateEntry', ['PUT'], 'entries/{id}', handlers.updateEntry);
route('deleteEntry', ['DELETE'], 'entries/{id}', handlers.deleteEntry);
route('getSettings', ['GET'], 'settings', handlers.getSettings);
route('putRates', ['PUT'], 'settings/rates', handlers.putRates);
route('putOwnChildren', ['PUT'], 'settings/own-children', handlers.putOwnChildren);
route('putStartDate', ['PUT'], 'settings/start-date', handlers.putStartDate);
route('putVacations', ['PUT'], 'settings/vacations', handlers.putVacations);
route('putOpening', ['PUT'], 'settings/opening', handlers.putOpening);
route('putSickDay', ['PUT'], 'sick-days', handlers.putSickDay);
route('putHolidays', ['PUT'], 'settings/holidays', handlers.putHolidays);
route('putMonthStatus', ['PUT'], 'month-status', handlers.putMonthStatus);
route('putZeroReg', ['PUT'], 'zero-registration', handlers.putZeroReg);
route('listDocuments', ['GET'], 'documents', handlers.listDocuments);
route('uploadDocument', ['POST'], 'documents', handlers.uploadDocument);
route('markDocumentsSeen', ['POST'], 'documents/seen', handlers.markDocumentsSeen);
route('updateDocument', ['PUT'], 'documents/{id}', handlers.updateDocument);
route('deleteDocument', ['DELETE'], 'documents/{id}', handlers.deleteDocument);
route('downloadDocument', ['GET'], 'documents/{id}/file', handlers.downloadDocument);
route('getInboundMail', ['GET'], 'inbound-mail', handlers.getInboundMail);
route('putMailSenders', ['PUT'], 'settings/mail-senders', handlers.putMailSenders);
route('listInbox', ['GET'], 'inbox', handlers.listInbox);
route('deleteInbox', ['DELETE'], 'inbox/{id}', handlers.deleteInbox);
route('downloadInbox', ['GET'], 'inbox/{id}/file', handlers.downloadInbox);
route('scanInbox', ['POST'], 'inbox/{id}/scan', handlers.scanInbox);
route('bookInbox', ['POST'], 'inbox/{id}/cost', handlers.bookInbox);
route('scanReceipt', ['POST'], 'costs/scan', handlers.scanReceipt);
route('listCostCategories', ['GET'], 'costs/categories', handlers.listCostCategories);
route('createCostCategory', ['POST'], 'costs/categories', handlers.createCostCategory);
route('updateCostCategory', ['PUT'], 'costs/categories/{key}', handlers.updateCostCategory);
route('deleteCostCategory', ['DELETE'], 'costs/categories/{key}', handlers.deleteCostCategory);
route('listRecurringCosts', ['GET'], 'costs/recurring', handlers.listRecurringCosts);
route('createRecurringCost', ['POST'], 'costs/recurring', handlers.createRecurringCost);
route('updateRecurringCost', ['PUT'], 'costs/recurring/{id}', handlers.updateRecurringCost);
route('deleteRecurringCost', ['DELETE'], 'costs/recurring/{id}', handlers.deleteRecurringCost);
route('listCosts', ['GET'], 'costs', handlers.listCosts);
route('listBankAccounts', ['GET'], 'bank/accounts', handlers.listBankAccounts);
route('createBankAccount', ['POST'], 'bank/accounts', handlers.createBankAccount);
route('updateBankAccount', ['PUT'], 'bank/accounts/{id}', handlers.updateBankAccount);
route('deleteBankAccount', ['DELETE'], 'bank/accounts/{id}', handlers.deleteBankAccount);
route('importBank', ['POST'], 'bank/import', handlers.importBank);
route('listBankTransactions', ['GET'], 'bank/transactions', handlers.listBankTransactions);
route('updateBankTransaction', ['PUT'], 'bank/transactions/{id}', handlers.updateBankTransaction);
route('deleteBankTransaction', ['DELETE'], 'bank/transactions/{id}', handlers.deleteBankTransaction);
route('createCost', ['POST'], 'costs', handlers.createCost);
route('updateCost', ['PUT'], 'costs/{id}', handlers.updateCost);
route('deleteCost', ['DELETE'], 'costs/{id}', handlers.deleteCost);
route('putAgencyLinks', ['PUT'], 'settings/agencies', handlers.putAgencyLinks);
route('putCareTypes', ['PUT'], 'settings/care-types', handlers.putCareTypes);
route('putHoursLogin', ['PUT'], 'settings/hours-login', handlers.putHoursLogin);
route('comparePortabase', ['POST'], 'portabase/compare', handlers.comparePortabase);
route('fillPortabase', ['POST'], 'portabase/fill', handlers.fillPortabase);
route('sendPortabase', ['POST'], 'portabase/send', handlers.sendPortabase);
route('listPayouts', ['GET'], 'portabase/payouts', handlers.listPayouts);
route('importPayouts', ['POST'], 'portabase/payouts', handlers.importPayouts);
route('importDownloads', ['POST'], 'portabase/downloads', handlers.importDownloads);
route('testHoursLogin', ['POST'], 'settings/hours-login/test', handlers.testHoursLogin);
route('putAgencyRates', ['PUT'], 'settings/agency-rates', handlers.putAgencyRates);
route('importPlanning', ['POST'], 'import/planning', handlers.importPlanning);
route('createAgency', ['POST'], 'agencies', handlers.createAgency);
route('updateAgency', ['PUT'], 'agencies/{id}', handlers.updateAgency);
route('putUsers', ['PUT'], 'settings/users', handlers.putUsers);

// Inloggen met een lokaal account
route('login', ['POST'], 'auth/login', handlers.login, { auth: 'public' });
route('loginMfa', ['POST'], 'auth/login-mfa', handlers.loginMfa, { auth: 'public' });
route('logout', ['POST'], 'auth/logout', handlers.logout, { auth: 'public' });
route('passwordResetInfo', ['GET'], 'auth/password-reset', handlers.passwordResetInfo, { auth: 'public' });
route('forgotPassword', ['POST'], 'auth/forgot-password', handlers.forgotPassword, { auth: 'public' });
route('checkLink', ['POST'], 'auth/check-link', handlers.checkLink, { auth: 'public' });
route('renewLink', ['POST'], 'auth/renew-link', handlers.renewLink, { auth: 'public' });
route('resetPassword', ['POST'], 'auth/reset-password', handlers.resetPassword, { auth: 'public' });
route('me', ['GET'], 'me', handlers.me, { allowMustChange: true });
route('putPrefs', ['PUT'], 'prefs', handlers.putPrefs, { allowMustChange: true });
route('changePassword', ['POST'], 'auth/change-password', handlers.changePassword, { auth: 'session', allowMustChange: true });
route('totpStart', ['POST'], 'auth/totp/start', handlers.totpStart, { auth: 'session' });
route('totpEnable', ['POST'], 'auth/totp/enable', handlers.totpEnable, { auth: 'session' });
route('totpDisable', ['POST'], 'auth/totp/disable', handlers.totpDisable, { auth: 'session' });
// Accountbeheer (recht accounts:manage: beheerder en admin, binnen hun eigen rol; zie handlers.js)
route('listAccounts', ['GET'], 'accounts', handlers.listAccounts);
route('createAccount', ['POST'], 'accounts', handlers.createAccount);
route('setAccountRole', ['PUT'], 'accounts/{email}/role', handlers.setAccountRole);
route('resetAccount', ['POST'], 'accounts/{email}/reset', handlers.resetAccount);
route('deleteAccount', ['DELETE'], 'accounts/{email}', handlers.deleteAccount);

// Platformbeheer (organisaties) en export van de eigen organisatie
route('listOrganisations', ['GET'], 'organisations', handlers.listOrganisations);
route('createOrganisation', ['POST'], 'organisations', handlers.createOrganisation);
route('renameOrganisation', ['PUT'], 'organisations/{id}', handlers.renameOrganisation);
route('addOrganisationManager', ['POST'], 'organisations/{id}/managers', handlers.addOrganisationManager);
route('deleteOrganisation', ['POST'], 'organisations/{id}/delete', handlers.deleteOrganisation);
route('restoreOrganisation', ['POST'], 'organisations/{id}/restore', handlers.restoreOrganisation);
route('purgeOrganisation', ['POST'], 'organisations/{id}/purge', handlers.purgeOrganisation);
route('putMailAddress', ['PUT'], 'organisations/{id}/mail-address', handlers.putMailAddress);
route('getPlan', ['GET'], 'organisations/{id}/plan', handlers.getPlan);
route('putPlan', ['PUT'], 'organisations/{id}/plan', handlers.putPlan);
route('getPricing', ['GET'], 'billing/pricing', handlers.getPricing);
route('putPricing', ['PUT'], 'billing/pricing', handlers.putPricing);
route('billingOverview', ['GET'], 'billing', handlers.billingOverview);
route('exportData', ['GET'], 'export', handlers.exportData);
route('deleteOwnOrganisation', ['POST'], 'organisation/delete', handlers.deleteOwnOrganisation);

// Facturen per mail: de maildienst levert hier de ruwe mail af (formulier, geen JSON en geen login; zie inbound.js). Het pad moet op 'mime'
// eindigen, anders stuurt Mailgun een ontlede mail. In de log staat alleen de uitkomst, nooit een adres of onderwerp.
app.http('receiveMail', {
  methods: ['POST'], route: 'inbound/mime', authLevel: 'anonymous',
  handler: async (request, context) => {
    try {
      if (!handlers.inboundAvailable(process.env)) throw new HttpError(404, 'Niet gevonden.');
      if (Number(request.headers.get('content-length') || 0) > handlers.MAX_MAIL) throw new HttpError(413, 'De mail is te groot.');
      let form;
      try { form = await request.formData(); } catch { throw new HttpError(400, 'Ongeldig verzoek.'); }
      const { results, ...response } = await handlers.receiveMail({ repo: getRepo(), env: process.env, form });
      context.log(`Inkomende mail: ${results.join(', ') || 'onbekend adres'}`);
      return response;
    } catch (e) {
      if (e instanceof HttpError) { context.warn(`${e.status} inkomende mail: ${e.message}`); return { status: e.status, jsonBody: { error: e.message } }; }
      context.error(e);
      return { status: 500, jsonBody: { error: 'Er ging iets mis.' } };
    }
  },
});
