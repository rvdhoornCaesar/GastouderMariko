# Afspraken voor (AI-)assistenten in dit project

Gastouder Uren is een web-app waarin een gastouder haar uren registreert; de eigenaar van de repo (haar man) bouwt hem stap voor stap uit met veel kleine verzoeken. Lees eerst `README.md`: daar staan de functies, het datamodel, de API, de infra en de back-upprocedure.

## Afspraken
- **Taal:** praat met de gebruiker in het Nederlands. Teksten in de app en commentaar in de code zijn Nederlands; identifiers zijn deels Nederlands.
- **Geen dataverlies:** bij elke wijziging aan het datamodel of een migratie mag er geen data verloren gaan. Migraties zijn herhaalbaar en schrijven alleen bij; maak vooraf een back-up (workflow *Back-up en herstel (tabellen)*) als een wijziging bestaande gegevens raakt.
- **Geen plaintext wachtwoorden:** nergens opslaan, loggen of teruggeven.
- **Productie:** deploys naar production worden alleen door de gebruiker goedgekeurd. Voer nooit zelf iets uit op production en zet nooit goedkeuring uit.
- **Geheimen en persoonsgegevens:** zet geen secrets, e-mailadressen of kindgegevens in code, commits, PR's of logs.
- **Doorgaan:** ga na een afgeronde stap door met de volgende; stop alleen als de gebruiker iets moet doen (merge, goedkeuring, instellingen in Azure of GitHub).

## Werkwijze per verzoek
1. Implementeer de wijziging; houd hem klein en in de stijl van de bestaande code.
2. Test: `cd backend && node --test` (draait tegen een lokale Azurite) en voor schermen een e2e-controle met Playwright tegen een lokale dev-server met Azurite.
3. Werk `README.md` bij (functie, API-tabel, instellingen).
4. Commit op een eigen branch, push en maak een PR tegen `main`; volg CI tot het groen is.
5. Meld in het Nederlands wat er is gedaan en wat de gebruiker nog moet doen (merge, goedkeuring van de productie-deploy, eventueel eerst een back-up).

## Architectuur in het kort
- `frontend/index.html`: één bestand, vanilla JS. `vacationOf(date)` is de centrale plek voor "dag zonder opvang" (vakantie, ziekte, feestdag).
- `backend/src`: Azure Functions v4. Routes staan dubbel (`/api/*` met sessiecookie en `/api/ms/*` voor Microsoft-login), gedefinieerd in `functions/api.js`; rechten in `permissions.js`.
- Opslag: Azure Table Storage. De gegevens van een administratie (organisatie) staan onder haar eigen PartitionKey in `children`, `entries` en `settings`; ga altijd via `repo.forInstance(id)`.
- Back-ups: `backend/scripts/backup*.js`, workflow `.github/workflows/backup.yml` (nachtelijk, herstel per administratie).

## Openstaand (stand 1 december 2026, middag)
- **Nachtelijke back-up:** hersteld op 1 december 2026 (tenant-ID, federated credential met het nieuwe subject en `AZURE_RESOURCE_GROUP` in `production-backup`; zie README). Draait nu drie keer per dag en slaat over als er die dag al een is geslaagd; handmatig te testen met omgeving `production-backup` (alleen `backup` en `list`). Controleer de eerste dagen of de geplande runs groen zijn.
- **Overlappende Bibaloe-aansluiting** in de productiegegevens: de gebruiker moet die zelf corrigeren bij Instellingen.
- **Regel maximaal 2 gastouderbureaus:** de ingangsdatum (vermoedelijk 1 juli 2026) is niet geverifieerd in het Staatsblad.
- **Collega-gastouder onboarden** via Admin → Organisaties.
- **Portabase / KidsKonnect-koppeling:** gebouwd zonder API, via de webpagina's (`backend/src/portabase.js`, README *Urensysteem*, *Vergelijken*, *Invullen* en *Verzenden*): per bureau een urensysteem met URL (Admin), versleutelde inloggegevens (Instellingen), en bij Overzicht vergelijken, invullen (met aanmaken) en verzenden, plus de maandstatus. Getest door de gebruiker tegen Bibaloe (opvanguren.nl). Nog niet in het echt gezien: hoe een **afgekeurde** registratie eruitziet (aanname: *Afgekeurd* bij Status); vraag bij de eerste keer om de paginabron (Ctrl+U). Wijzigt Portabase zijn pagina's, dan breekt de koppeling: vraag de gebruiker om de paginabron, niet om *Opslaan als* (Vue vult de gegevens pas in de browser in). Een partnerformulier voor een echte API is door de gebruiker ingestuurd.
- **Herstel in de tijd:** nachtelijke back-ups en herstel per administratie zijn klaar (nauwkeurig tot de dag). Een wijzigingslog voor herstel op de minuut is nog niet gebouwd.
- **0-registratie:** gebouwd (Overzicht, *Lopend contract, geen uren*; Portabase invullen en verzenden). Nog niet in het echt gezien of Portabase voor 0 uren iets extra's vraagt; vraag bij de eerste keer om de paginabron als het misgaat.
- **Commercieel plan (stand 13 december 2026, besluiten van de gebruiker):** de doelgroep is eerst gastouders; later komt er een reseller-module voor bureaus, eventueel met een vergoeding (zonder inzage in gegevens). De prijs is per *actief kind* per maand (ongeveer € 1, met een maximum van ongeveer € 10 per maand), met handmatige prijzen per organisatie in Admin. Actief = geschreven uren, een 0-registratie of vaste uren per maand in die maand. De KvK-inschrijving komt pas als er geld gevraagd wordt; tot dan wordt alleen berekend en getoond, niet gefactureerd. De basis is alles wat er nu is. Betaalde modules: **Documenten** (Blob Storage; o.a. de getekende RI uit Portabase, het pedagogisch ontwikkelplan, het vluchtplan, de betaalbewijzen van ouders uit Portabase, VOG/EHBO met vervaldatums), **Financieel** (kosten, jaaroverzicht voor de Belastingdienst, eerst bankafschriften importeren en later PSD2 via een vergunde partij) en later de **reseller-module**. Volgorde: (1) modules aan/uit en prijsafspraken per organisatie in Admin, plus de berekening van actieve kinderen (**gebouwd**, `backend/src/billing.js`; per module een vast bedrag per maand of per kind met een optioneel maximum, naar keuze van de gebruiker); (2) Documenten (**gebouwd**: zelf uploaden, `backend/src/documents.js`, Blob-container `documenten`; ophalen uit Portabase komt later, vraag dan om de paginabron); (3) Financieel (**deel 1 gebouwd**: kosten en jaaroverzicht, `backend/src/costs.js`; **deel 2 gebouwd**: terugkerende kosten en de verwachting voor de rest van het jaar; daarna bankrekeningen en het importeren van afschriften, zie hieronder); (4) export en verwijderen per organisatie, zelf aanmelden, juridische stukken (verwerkersovereenkomst, voorwaarden, privacyverklaring); (5) KvK, Mollie en facturen; (6) PSD2 en reseller. Vaste uren per maand tellen ook als actief kind (besluit gebruiker). **Bankrekeningen (wens gebruiker, 13 december 2026):** meerdere rekeningen per organisatie, elk aangemerkt als *zakelijk* (alleen voor de opvang) of *gemengd* (ook privé). Bij een gemengde rekening kies je bij het importeren per regel of hij meetelt (aan/uit). Geïmporteerde regels kun je weer verwijderen. Handmatige regels (de kosten van nu) blijven zichtbaar als handmatig en kunnen later aan een geïmporteerde regel worden gekoppeld.
- **Ideeën, niet gevraagd:** kind afwezig melden, privacy-export per kind.
