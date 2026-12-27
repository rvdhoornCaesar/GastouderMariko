// Gastouder Uren (één omgeving per deployment; draai met environmentName=test en =production): Static Web App Free (frontend + managed functions als backend) + Storage (Table Storage).
@description('Basisnaam voor alle resources (kleine letters/cijfers, 3-14 tekens).')
@minLength(3)
@maxLength(14)
param baseName string = 'gastouder'

@description('Omgeving: test of production. Elke omgeving krijgt eigen resources.')
@allowed(['test', 'production'])
param environmentName string = 'test'

@description('Regio. Static Web Apps ondersteunt maar enkele regio\'s, o.a. westeurope.')
param location string = 'westeurope'

@description('E-mail (wachtwoord vergeten) via Azure Communication Services. Eerst de resourceprovider Microsoft.Communication registreren; in de pipeline aan met de GitHub-variabele ENABLE_EMAIL=true.')
param enableEmail bool = false

@description('Eigen maildomein (bijvoorbeeld gastouderuren.nl; leeg = alleen een domein van Azure, zonder DNS).')
param emailDomain string = ''

@description('Is het eigen maildomein geverifieerd (DNS-records gezet en op Verifiëren geklikt)? Pas dan wordt het gekoppeld en gaat de mail van noreply@<domein>. In de pipeline met EMAIL_DOMAIN_VERIFIED=true.')
param emailDomainVerified bool = false

@description('Adres van de app voor de links in mails (https://...). Leeg = de standaard-hostnaam van de Static Web App.')
param appUrl string = ''

@description('Bonnetjes herkennen (winkel, datum, totaal) met Azure AI Document Intelligence. Eerst de resourceprovider Microsoft.CognitiveServices registreren; in de pipeline aan met de GitHub-variabele ENABLE_RECEIPTS=true.')
param enableReceipts bool = false

@description('Prijsniveau van Document Intelligence: F0 (gratis, 500 pagina\'s per maand, maar maar één gratis per abonnement) of S0 (betalen per pagina). In de pipeline met de GitHub-variabele RECEIPTS_SKU.')
@allowed(['F0', 'S0'])
param receiptsSku string = 'F0'

@description('Domein waarop facturen per mail binnenkomen (bijvoorbeeld bon.gastouderuren.nl; leeg = uit). De mail loopt via Mailgun, zie README.')
param inboundMailDomain string = ''

@description('HTTP webhook signing key van Mailgun (GitHub-secret INBOUND_MAIL_KEY); leeg = facturen per mail ontvangen staat uit.')
@secure()
param inboundMailKey string = ''

@description('Komma-gescheiden e-mailadressen (Microsoft-account) die de app mogen gebruiken.')
param allowedUsers string

@description('Sleutel waarmee de geheimen voor tweestapsverificatie worden versleuteld. De pipeline behoudt de bestaande waarde en maakt er bij de eerste deploy een aan; wijzig hem niet handmatig (dan moet iedereen 2FA opnieuw instellen).')
@secure()
@minLength(32)
param totpKey string

var envShort = environmentName == 'production' ? 'prd' : 'tst'
var prefix = '${baseName}-${envShort}'
var suffix = uniqueString(resourceGroup().id)
var storageName = take('${baseName}${envShort}${suffix}', 24)

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

// Bestanden van de module Documenten (container 'documenten', niet openbaar). Zacht verwijderen: een verwijderd bestand of een verwijderde
// container is 30 dagen terug te halen (Azure Portal → opslagaccount → Containers → 'Verwijderde blobs weergeven').
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    deleteRetentionPolicy: { enabled: true, days: 30 }
    containerDeleteRetentionPolicy: { enabled: true, days: 30 }
  }
}
resource documentContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'documenten'
  properties: { publicAccess: 'None' }
}

var storageConnection = 'DefaultEndpointsProtocol=https;AccountName=${storage.name};AccountKey=${storage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'

// Monitoring: Application Insights (workspace-based). Dagelijks plafond op de opslag houdt de kosten rond nul.
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-logs-${suffix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: json('0.1') }
  }
}

resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${prefix}-ai-${suffix}'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
    IngestionMode: 'LogAnalytics'
  }
}

// Free-tier met managed functions (de API uit backend/ draait binnen de Static Web App).
// Upgraden naar een eigen Function App: SKU naar Standard, Function App + linkedBackends toevoegen (zie README).
resource swa 'Microsoft.Web/staticSites@2023-12-01' = {
  name: '${prefix}-web-${suffix}'
  location: location
  sku: { name: 'Free', tier: 'Free' }
  properties: {}
}

// --- E-mail (Azure Communication Services). Een domein van Azure werkt meteen; een eigen domein pas na verificatie via DNS, daarna wordt
// het gekoppeld en de afzender. Resources met location 'global' en data in Europa.
var useOwnDomain = enableEmail && !empty(emailDomain)
resource emailService 'Microsoft.Communication/emailServices@2023-04-01' = if (enableEmail) {
  name: '${prefix}-mail-${suffix}'
  location: 'global'
  properties: { dataLocation: 'Europe' }
}
resource azureDomain 'Microsoft.Communication/emailServices/domains@2023-04-01' = if (enableEmail) {
  parent: emailService
  name: 'AzureManagedDomain'
  location: 'global'
  properties: { domainManagement: 'AzureManaged', userEngagementTracking: 'Disabled' }
}
resource ownDomain 'Microsoft.Communication/emailServices/domains@2023-04-01' = if (useOwnDomain) {
  parent: emailService
  name: empty(emailDomain) ? 'geen' : emailDomain
  location: 'global'
  properties: { domainManagement: 'CustomerManaged', userEngagementTracking: 'Disabled' }
}
resource noreply 'Microsoft.Communication/emailServices/domains/senderUsernames@2023-04-01' = if (useOwnDomain) {
  parent: ownDomain
  name: 'noreply'
  properties: { username: 'noreply', displayName: 'Gastouder Uren' }
}
resource communication 'Microsoft.Communication/communicationServices@2023-04-01' = if (enableEmail) {
  name: '${prefix}-acs-${suffix}'
  location: 'global'
  properties: { dataLocation: 'Europe', linkedDomains: useOwnDomain && emailDomainVerified ? [azureDomain.id, ownDomain.id] : [azureDomain.id] }
}
var mailFrom = !enableEmail ? '' : (useOwnDomain && emailDomainVerified ? 'noreply@${emailDomain}' : 'DoNotReply@${azureDomain!.properties.mailFromSenderDomain}')

// Bonnetjes herkennen (backend/src/receipts.js). De sleutel gaat als app setting naar de functions; de bon wordt alleen gelezen, niet bewaard.
resource docIntel 'Microsoft.CognitiveServices/accounts@2024-10-01' = if (enableReceipts) {
  name: '${prefix}-di-${suffix}'
  location: location
  kind: 'FormRecognizer'
  sku: { name: receiptsSku }
  properties: {
    customSubDomainName: '${prefix}-di-${suffix}'
    publicNetworkAccess: 'Enabled'
  }
}

resource appSettings 'Microsoft.Web/staticSites/config@2023-12-01' = {
  parent: swa
  name: 'appsettings'
  properties: {
    TABLES_CONNECTION: storageConnection
    ALLOWED_USERS: allowedUsers
    TOTP_KEY: totpKey
    APPLICATIONINSIGHTS_CONNECTION_STRING: insights.properties.ConnectionString
    ACS_CONNECTION: enableEmail ? communication!.listKeys().primaryConnectionString : ''
    MAIL_FROM: mailFrom
    APP_URL: empty(appUrl) ? 'https://${swa.properties.defaultHostname}' : appUrl
    INBOUND_MAIL_DOMAIN: inboundMailDomain
    INBOUND_MAIL_KEY: inboundMailKey
    DOCINTEL_ENDPOINT: enableReceipts ? docIntel!.properties.endpoint : ''
    DOCINTEL_KEY: enableReceipts ? docIntel!.listKeys().key1 : ''
  }
}

output frontendUrl string = 'https://${swa.properties.defaultHostname}'
output staticWebAppName string = swa.name
output appInsightsName string = insights.name
output mailFrom string = mailFrom
@description('DNS-records om het eigen maildomein te verifiëren (Domain, SPF, DKIM, DKIM2, DMARC); leeg zonder eigen domein.')
output emailDnsRecords object = useOwnDomain ? ownDomain!.properties.verificationRecords : {}
