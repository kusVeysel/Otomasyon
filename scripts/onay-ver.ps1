# Bekleyen bir onay istegine karar verir.
# Kullanim:
#   powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId <id> -Karar onayla -Yorum "tamam"
#   powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId <id> -Karar reddet -Yorum "hayir, cunku ..."
# Bekleyen onaylari listelemek icin -OnayId vermeden calistirin.
param(
  [string]$OnayId,
  [ValidateSet('onayla', 'reddet')][string]$Karar = 'onayla',
  [string]$Yorum = $null,
  [string]$Api = 'http://127.0.0.1:8080'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$line = Select-String -Path (Join-Path $root '.env') -Pattern '^BOOTSTRAP_ADMIN_TOKEN=' | Select-Object -First 1
$token = ($line.Line -split '=', 2)[1].Trim().Trim('"')
$H = @{ authorization = "Bearer $token" }

if (-not $OnayId) {
  $p = Invoke-RestMethod -Uri "$Api/v1/approvals?status=PENDING" -Headers $H
  if (-not $p.items) { Write-Host 'Bekleyen onay yok.'; exit 0 }
  $p.items | ForEach-Object {
    [pscustomobject]@{ id = $_.id; neden = $_.reason; guven = $_.request.confidence; dusunce = $_.request.thought_summary; bitis = $_.expires_at }
  } | Format-List
  exit 0
}

# Tek kullanimlik token al, sonra karar ver.
$t = (Invoke-RestMethod -Method Post -Uri "$Api/v1/approvals/$OnayId/token" -Headers $H).token
$body = @{ token = $t; decision = $(if ($Karar -eq 'onayla') { 'approve' } else { 'reject' }); comment = $Yorum } | ConvertTo-Json -Compress
$r = Invoke-RestMethod -Method Post -Uri "$Api/v1/approvals/$OnayId/decision" -Headers $H -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
Write-Host ("Karar kaydedildi: {0}. Ajan kaldigi yerden devam ediyor." -f $r.approval.status) -ForegroundColor Green
Write-Host ("Sonucu gormek icin: Invoke-RestMethod {0}/v1/executions/{1} -Headers @{{authorization='Bearer <token>'}}" -f $Api, $r.approval.execution_id)
