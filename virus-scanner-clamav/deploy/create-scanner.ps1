# Creates the "scanner" Container App from containerapp.yaml, copying the S3
# settings, S3 credentials and GHCR pull credentials from the FormSG app.
# Secret values are only written to a temp file, which is deleted afterwards.
#   powershell -ExecutionPolicy Bypass -File virus-scanner-clamav\deploy\create-scanner.ps1
param(
  [string]$ResourceGroup = 'formsg',
  [string]$SourceApp = 'app',
  [string]$CleanBucket = 'formsg-virus-scanner-clean'
)
$ErrorActionPreference = 'Stop'

$app = az containerapp show -n $SourceApp -g $ResourceGroup -o json | Out-String | ConvertFrom-Json
if (-not $app) { throw "Could not read container app '$SourceApp'" }
$vars = $app.properties.template.containers[0].env
function Get-AppEnv([string]$name) {
  $v = ($vars | Where-Object { $_.name -eq $name }).value
  if (-not $v) { throw "FormSG app has no value for $name" }
  return $v
}
function Q([string]$s) { "'" + $s.Replace("'", "''") + "'" }

$reg = $app.properties.configuration.registries | Where-Object { $_.server -eq 'ghcr.io' } | Select-Object -First 1
if (-not $reg) { throw "FormSG app has no ghcr.io registry configured" }
$regPass = az containerapp secret show -n $SourceApp -g $ResourceGroup --secret-name $reg.passwordSecretRef --query value -o tsv
if (-not $regPass) { throw "Could not read the GHCR password secret" }

$yaml = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'containerapp.yaml'))
$yaml = $yaml.Replace('<region, same as the FormSG app, e.g. southeastasia>', $app.location)
$yaml = $yaml.Replace('/subscriptions/<subscription-id>/resourceGroups/formsg/providers/Microsoft.App/managedEnvironments/<environment-name>', $app.properties.managedEnvironmentId)
$yaml = $yaml.Replace('<SeaweedFS access key>', (Q (Get-AppEnv 'AWS_ACCESS_KEY_ID')))
$yaml = $yaml.Replace('<SeaweedFS secret key>', (Q (Get-AppEnv 'AWS_SECRET_ACCESS_KEY')))
$yaml = $yaml.Replace('<SeaweedFS S3 URL reachable from Azure, e.g. http://10.0.0.4:8333>', (Get-AppEnv 'AWS_ENDPOINT'))
$yaml = $yaml.Replace('<same as GUARDDUTY_QUARANTINE_S3_BUCKET on the FormSG app>', (Get-AppEnv 'GUARDDUTY_QUARANTINE_S3_BUCKET'))
$yaml = $yaml.Replace('<same as GUARDDUTY_CLEAN_S3_BUCKET on the FormSG app>', $CleanBucket)
$registryBlock = "    registries:`n      - server: ghcr.io`n        username: $($reg.username)`n        passwordSecretRef: ghcr-password`n    secrets:`n      - name: ghcr-password`n        value: $(Q $regPass)`n"
$yaml = $yaml.Replace("    secrets:`n", $registryBlock)
if ($yaml -match ':\s*<') { throw 'An unfilled <...> placeholder is left in the template' }

$tmp = Join-Path $env:TEMP "scanner-$([guid]::NewGuid()).yaml"
try {
  [IO.File]::WriteAllText($tmp, $yaml, (New-Object Text.UTF8Encoding $false))
  az containerapp create -n scanner -g $ResourceGroup --yaml $tmp --query "{name:name,state:properties.provisioningState,fqdn:properties.configuration.ingress.fqdn}" -o table
  if ($LASTEXITCODE -ne 0) { throw 'az containerapp create failed' }
} finally {
  Remove-Item -Force $tmp -ErrorAction SilentlyContinue
}
