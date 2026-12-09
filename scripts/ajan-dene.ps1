# Musteri mesaji ajanini dener.
# Kullanim (proje klasorunde):
#   powershell -ExecutionPolicy Bypass -File scripts\ajan-dene.ps1 -Mesaj "Siparisim 5 gundur gelmedi"
# Ilk calistirmada examples\ajan-musteri.json akisini sisteme kaydeder, sonra hep onu kullanir.
param(
  [Parameter(Mandatory = $true)][string]$Mesaj,
  [string]$Api = 'http://127.0.0.1:8080',
  [int]$BeklemeSn = 600
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# --- Token: .env icindeki BOOTSTRAP_ADMIN_TOKEN ---
$line = Select-String -Path (Join-Path $root '.env') -Pattern '^BOOTSTRAP_ADMIN_TOKEN=' | Select-Object -First 1
if (-not $line) { throw '.env icinde BOOTSTRAP_ADMIN_TOKEN bulunamadi' }
$token = ($line.Line -split '=', 2)[1].Trim().Trim('"')
$H = @{ authorization = "Bearer $token" }

function Send-Json([string]$Method, [string]$Path, $Body) {
  $json = $Body | ConvertTo-Json -Depth 20 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  Invoke-RestMethod -Method $Method -Uri "$Api$Path" -Headers $H -ContentType 'application/json; charset=utf-8' -Body $bytes
}

# --- Akisi bul ya da olustur ---
$name = 'ajan-musteri-mesaji'
$list = Invoke-RestMethod -Uri "$Api/v1/workflows?limit=200" -Headers $H
$wf = $list.items | Where-Object { $_.name -eq $name } | Select-Object -First 1
if ($wf) {
  $wfId = $wf.id
} else {
  $def = [IO.File]::ReadAllText((Join-Path $root 'examples\ajan-musteri.json'), [Text.Encoding]::UTF8)
  $created = Invoke-RestMethod -Method Post -Uri "$Api/v1/workflows" -Headers $H -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($def))
  $wfId = $created.workflow.id
  Write-Host "Akis olusturuldu: $wfId" -ForegroundColor DarkGray
}

# --- Calistir ---
$ack = Send-Json 'Post' "/v1/workflows/$wfId/executions" @{ payload = @{ mesaj = $Mesaj } }
$eid = $ack.execution_id
Write-Host "Yurutme: $eid  (ajan dusunuyor, ilk calismada model yuklenirken 1-2 dk surebilir)" -ForegroundColor Cyan

# --- Bekle ---
$deadline = (Get-Date).AddSeconds($BeklemeSn)
do {
  Start-Sleep -Seconds 3
  $r = Invoke-RestMethod -Uri "$Api/v1/executions/$eid" -Headers $H
  $s = $r.execution.status
  Write-Host -NoNewline '.'
} while ($s -notin @('COMPLETED', 'FAILED', 'CANCELLED', 'WAITING_APPROVAL') -and (Get-Date) -lt $deadline)
Write-Host ''

# --- Sonuc ---
$ajanRun = $r.node_runs | Where-Object { $_.node_id -eq 'ajan' } | Select-Object -Last 1
switch ($s) {
  'COMPLETED' {
    $k = $r.execution.result.outputs.sonuc.karar
    Write-Host "`n=== SONUC ===" -ForegroundColor Green
    Write-Host ("Kategori : {0}" -f $k.kategori)
    Write-Host ("Aciliyet : {0}" -f $k.aciliyet)
    Write-Host ("Ozet     : {0}" -f $k.ozet)
    Write-Host ("Yanit    : {0}" -f $k.yanit)
  }
  'WAITING_APPROVAL' {
    $ap = $r.approvals | Where-Object { $_.status -eq 'PENDING' } | Select-Object -First 1
    Write-Host "`n=== AJAN ONAY ISTIYOR ===" -ForegroundColor Yellow
    Write-Host ("Neden    : {0}  (guven {1})" -f $ap.reason, $ap.request.confidence)
    Write-Host ("Dusunce  : {0}" -f $ap.request.thought_summary)
    Write-Host ("Oneri    : {0}" -f ($ap.request.arguments | ConvertTo-Json -Compress -Depth 10))
    Write-Host "`nKarar vermek icin:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId $($ap.id) -Karar onayla -Yorum `"...`""
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId $($ap.id) -Karar reddet -Yorum `"...`""
  }
  'FAILED' {
    Write-Host "`n=== BASARISIZ ===" -ForegroundColor Red
    $r.execution.error | ConvertTo-Json -Depth 10
  }
  default { Write-Host "Zaman doldu, durum: $s. Sonra tekrar bakin: GET $Api/v1/executions/$eid" -ForegroundColor Yellow }
}

if ($ajanRun -and $ajanRun.agent) {
  Write-Host "`n--- Ajanin adimlari ---" -ForegroundColor DarkGray
  foreach ($h in $ajanRun.agent.history) {
    Write-Host ("{0}. {1} {2} -> {3} (guven {4})" -f $h.step, $h.action, $h.target, $h.outcome, $h.confidence) -ForegroundColor DarkGray
  }
}
Write-Host "`nYurutme id: $eid" -ForegroundColor DarkGray
