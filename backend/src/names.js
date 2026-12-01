const v = require('./validation');

// Naam van een persoon zoals getoond (kop, "gezet door", lijsten met gebruikers): de eigen naam uit de voorkeuren, anders de naam van het
// lokale account, anders leeg (dan wordt het e-mailadres getoond).
async function displayNameOf(repo, email) {
  const prefs = await repo.getUserPrefs(email);
  if (prefs && prefs.name) return prefs.name;
  const account = repo.getAccount ? await repo.getAccount(email) : null;
  return (account && account.name && account.name !== email) ? account.name : '';
}

// Naam opgeven bij het toevoegen van een gebruiker: wordt de beginnaam van die persoon (in diens voorkeuren), zodat de persoon hem later
// zelf kan aanpassen. Heeft de persoon al een naam (zelf ingesteld of eerder opgegeven), dan blijft die staan.
async function presetName(repo, email, raw) {
  const name = v.parseDisplayName(raw);
  if (!name) return;
  const prefs = await repo.getUserPrefs(email);
  if (prefs && prefs.name) return;
  await repo.setUserPrefs(email, { ...(prefs || {}), name });
}

module.exports = { displayNameOf, presetName };
