#!/usr/bin/env bash
# Controleert (en herstelt na bevestiging) alles wat de nachtelijke back-up nodig heeft om bij Azure in te loggen:
#   1. een federated credential in de app-registratie voor de GitHub-omgeving production-backup (met het subject zoals GitHub het
#      nu stuurt: repo:<eigenaar>@<id>/<repo>@<id>:environment:production-backup);
#   2. de secrets AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID en de variabele AZURE_RESOURCE_GROUP in die omgeving.
# Toegang tot Entra in de portal is niet nodig: als eigenaar van de app-registratie mag je de federated credentials beheren.
# Draai dit in Azure Cloud Shell (heeft az en gh), ingelogd op de juiste subscription:
#   gh auth login
#   bash scripts/setup-backup-env.sh
# Er verandert niets zonder dat je het bevestigt.
set -euo pipefail

REPO="rvdhoornCaesar/GastouderMariko"
APP_NAME="gastouder-github"
RG_PROD="GastouderMariko"
ENV_NAME="production-backup"
ISSUER="https://token.actions.githubusercontent.com"
AUDIENCE="api://AzureADTokenExchange"

ask() { read -r -p "$1 [j/N] " a; [ "$a" = "j" ]; }

az account show > /dev/null 2>&1 || az login
SUB_ID=$(az account show --query id -o tsv)
SUB_NAME=$(az account show --query name -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)

CLIENT_ID=$(az ad app list --display-name "$APP_NAME" --query "[0].appId" -o tsv 2>/dev/null || true)
if [ -z "$CLIENT_ID" ]; then
  echo "App-registratie '$APP_NAME' niet gevonden. Jouw app-registraties:"
  az ad app list --show-mine --query "[].{naam:displayName, appId:appId}" -o table
  read -r -p "appId van de app die GitHub gebruikt (gelijk aan AZURE_CLIENT_ID): " CLIENT_ID
fi

# Het subject bevat de vaste nummers van eigenaar en repository; met gh worden ze opgevraagd, anders de bekende waarden.
OWNER_ID=25002065; REPO_ID=1428093252
if command -v gh > /dev/null && gh auth status > /dev/null 2>&1; then
  OWNER_ID=$(gh api "repos/$REPO" --jq .owner.id); REPO_ID=$(gh api "repos/$REPO" --jq .id)
fi
OWNER=${REPO%%/*}; NAME=${REPO##*/}
SUBJECT="repo:${OWNER}@${OWNER_ID}/${NAME}@${REPO_ID}:environment:${ENV_NAME}"

echo "Subscription:     $SUB_NAME"
echo "App (client-id):  $CLIENT_ID"
echo "Gezocht subject:  $SUBJECT"
echo
echo "== Federated credentials van de app"
az ad app federated-credential list --id "$CLIENT_ID" --query "[].{naam:name, subject:subject}" -o table

found=$(az ad app federated-credential list --id "$CLIENT_ID" --query "length([?subject=='$SUBJECT' && issuer=='$ISSUER'])" -o tsv)
if [ "$found" != "0" ]; then
  echo "OK: de federated credential voor $ENV_NAME bestaat al."
else
  echo "Ontbreekt: een federated credential met subject $SUBJECT"
  if ask "Nu aanmaken?"; then
    cred="github-${ENV_NAME}"
    taken=$(az ad app federated-credential list --id "$CLIENT_ID" --query "length([?name=='$cred'])" -o tsv)
    [ "$taken" = "0" ] || cred="${cred}-nieuw"
    tmp=$(mktemp)
    printf '{"name":"%s","issuer":"%s","subject":"%s","audiences":["%s"],"description":"GitHub Actions, omgeving %s (nachtelijke back-up)"}\n' \
      "$cred" "$ISSUER" "$SUBJECT" "$AUDIENCE" "$ENV_NAME" > "$tmp"
    az ad app federated-credential create --id "$CLIENT_ID" --parameters "@$tmp" --query "{naam:name, subject:subject}" -o table
    rm -f "$tmp"
    echo "Aangemaakt."
  fi
fi

echo
echo "== GitHub-omgeving $ENV_NAME"
if ! command -v gh > /dev/null || ! gh auth status > /dev/null 2>&1; then
  echo "gh is niet ingelogd (gh auth login); de secrets en variabele van $ENV_NAME worden niet gecontroleerd."
else
  echo "Aanwezige secrets:";  gh secret list   --repo "$REPO" --env "$ENV_NAME" || true
  echo "Aanwezige variabelen:"; gh variable list --repo "$REPO" --env "$ENV_NAME" || true
  echo "Waarden die de back-up nodig heeft (dezelfde als bij de deploy naar production):"
  echo "  AZURE_CLIENT_ID=$CLIENT_ID  AZURE_TENANT_ID=$TENANT_ID  AZURE_SUBSCRIPTION_ID=$SUB_ID  AZURE_RESOURCE_GROUP=$RG_PROD"
  if ask "Deze drie secrets en de variabele nu (opnieuw) in $ENV_NAME zetten?"; then
    gh secret set AZURE_CLIENT_ID       --repo "$REPO" --env "$ENV_NAME" --body "$CLIENT_ID"
    gh secret set AZURE_TENANT_ID       --repo "$REPO" --env "$ENV_NAME" --body "$TENANT_ID"
    gh secret set AZURE_SUBSCRIPTION_ID --repo "$REPO" --env "$ENV_NAME" --body "$SUB_ID"
    gh variable set AZURE_RESOURCE_GROUP --repo "$REPO" --env "$ENV_NAME" --body "$RG_PROD"
    echo "Gezet."
  fi
fi

echo
echo "Klaar. Wacht een minuut en start in GitHub: Actions -> Back-up en herstel (tabellen) -> Run workflow, omgeving $ENV_NAME, opdracht backup."
