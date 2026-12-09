# Herhangi bir is akisi JSON dosyasini sisteme kaydeder (yoksa), elle calistirir ve sonucu gosterir.
# Kullanim (proje klasorunde):
#   powershell -ExecutionPolicy Bypass -File scripts\ajan-calistir.ps1 -Akis examples\ajan-hava.json -Girdi "sehir=Ankara"
#   Birden fazla alan: -Girdi "sehir=Izmir;gun=2"   (JSON da olur, ama PowerShell 5.1 tirnaklari bozabilir)
# JSON dosyasini degistirdiyseniz -Guncelle ekleyin: ayni isimli akisin yeni surumu kaydedilir.
param(
  [Parameter(Mandatory = $true)][string]$Akis,
  [string]$Girdi = '{}',
  [switch]$Guncelle,
  [string]$Api = 'http://127.0.0.1:8080',
  [int]$BeklemeSn = 600
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$line = Select-String -Path (Join-Path $root '.env') -Pattern '^BOOTSTRAP_ADMIN_TOKEN=' | Select-Object -First 1
if (-not $line) { throw '.env icinde BOOTSTRAP_ADMIN_TOKEN bulunamadi' }
$token = ($line.Line -split '=', 2)[1].Trim().Trim('"')
$H = @{ authorization = "Bearer $token" }
$CT = 'application/json; charset=utf-8'
# Basindaki virgul: PowerShell'in byte dizisini tek tek ogelere acmasini engeller.
function Get-Utf8Bytes([string]$s) { return , ([Text.Encoding]::UTF8.GetBytes($s)) }

# --- Akis tanimi ---
$path = if ([IO.Path]::IsPathRooted($Akis)) { $Akis } else { Join-Path $root $Akis }
$defText = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
$name = ($defText | ConvertFrom-Json).name

$list = Invoke-RestMethod -Uri "$Api/v1/workflows?limit=200" -Headers $H
$wf = $list.items | Where-Object { $_.name -eq $name } | Select-Object -First 1
try {
  if (-not $wf) {
    $wfId = (Invoke-RestMethod -Method Post -Uri "$Api/v1/workflows" -Headers $H -ContentType $CT -Body (Get-Utf8Bytes $defText)).workflow.id
    Write-Host "Akis olusturuldu: $name ($wfId)" -ForegroundColor DarkGray
  } elseif ($Guncelle) {
    $wfId = $wf.id
    $v = (Invoke-RestMethod -Method Put -Uri "$Api/v1/workflows/$wfId" -Headers $H -ContentType $CT -Body (Get-Utf8Bytes $defText)).workflow.version
    Write-Host "Akis guncellendi: $name surum $v" -ForegroundColor DarkGray
  } else {
    $wfId = $wf.id
  }
} catch {
  Write-Host 'Akis tanimi reddedildi:' -ForegroundColor Red
  if ($_.ErrorDetails.Message) { ($_.ErrorDetails.Message | ConvertFrom-Json).error | ConvertTo-Json -Depth 10 } else { throw }
  exit 1
}

# --- Girdi: JSON ya da basit "anahtar=deger;anahtar2=deger2" ---
$payload = $null
try { $payload = $Girdi | ConvertFrom-Json } catch { $payload = $null }
if ($null -eq $payload) {
  $payload = [ordered]@{}
  foreach ($pair in ($Girdi -split ';')) {
    if ($pair -match '^\s*([^=]+?)\s*=(.*)$') { $payload[$Matches[1]] = $Matches[2].Trim() }
  }
}

# --- Calistir ---
$body = @{ payload = $payload } | ConvertTo-Json -Depth 20 -Compress
$ack = Invoke-RestMethod -Method Post -Uri "$Api/v1/workflows/$wfId/executions" -Headers $H -ContentType $CT -Body (Get-Utf8Bytes $body)
$eid = $ack.execution_id
Write-Host "Yurutme: $eid  (ajan calisiyor...)" -ForegroundColor Cyan

$deadline = (Get-Date).AddSeconds($BeklemeSn)
do {
  Start-Sleep -Seconds 3
  $r = Invoke-RestMethod -Uri "$Api/v1/executions/$eid" -Headers $H
  $s = $r.execution.status
  Write-Host -NoNewline '.'
} while ($s -notin @('COMPLETED', 'FAILED', 'CANCELLED', 'WAITING_APPROVAL') -and (Get-Date) -lt $deadline)
Write-Host ''

# --- Ajan adimlari ---
foreach ($run in ($r.node_runs | Where-Object { $_.agent })) {
  Write-Host "`n--- '$($run.node_id)' ajaninin adimlari ---" -ForegroundColor DarkGray
  foreach ($h in $run.agent.history) {
    Write-Host ("{0}. {1} {2} -> {3} (guven {4})`n   {5}" -f $h.step, $h.action, $h.target, $h.outcome, $h.confidence, $h.thought_summary) -ForegroundColor DarkGray
  }
}

switch ($s) {
  'COMPLETED' {
    Write-Host "`n=== SONUC ===" -ForegroundColor Green
    $r.execution.result.outputs | ConvertTo-Json -Depth 20
  }
  'WAITING_APPROVAL' {
    $ap = $r.approvals | Where-Object { $_.status -eq 'PENDING' } | Select-Object -First 1
    Write-Host "`n=== AJAN ONAY ISTIYOR ===" -ForegroundColor Yellow
    Write-Host ("Neden   : {0} (guven {1})" -f $ap.reason, $ap.request.confidence)
    Write-Host ("Dusunce : {0}" -f $ap.request.thought_summary)
    Write-Host ("Istek   : {0} {1} {2}" -f $ap.request.action, $ap.request.target, ($ap.request.arguments | ConvertTo-Json -Compress -Depth 10))
    Write-Host "`nKarar: powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId $($ap.id) -Karar onayla|reddet -Yorum `"...`""
  }
  'FAILED' {
    Write-Host "`n=== BASARISIZ ===" -ForegroundColor Red
    $r.execution.error | ConvertTo-Json -Depth 10
  }
  default { Write-Host "Zaman doldu, durum: $s (yurutme $eid)" -ForegroundColor Yellow }
}
Write-Host "`nYurutme id: $eid" -ForegroundColor DarkGray
