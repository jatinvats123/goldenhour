# Keeps an eye on the public demo link (the cloudflared quick tunnel) during judging.
# Every few minutes it opens the link through the internet. If the link fails twice in a row it restarts the
# tunnel, copies the new link to the clipboard and shows a Windows notification. If the internet itself is
# down it says so instead. It never deletes anything; it only starts or restarts the compose services.
#   powershell -ExecutionPolicy Bypass -File scripts\watch-link.ps1            (Ctrl+C to stop)
param([int]$EverySeconds = 180)

$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP "goldenhour-watch.log"
Add-Type -AssemblyName System.Windows.Forms
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Information
$tray.Visible = $true
$tray.Text = "GoldenHour link checker"

function Write-Log($msg) {
  $line = "$(Get-Date -Format 'HH:mm:ss')  $msg"
  Write-Host $line
  Add-Content -Path $log -Value $line
}

function Show-Alert($title, $msg) {
  Write-Log "ALERT: $title - $msg"
  [console]::beep(880, 400)
  $tray.ShowBalloonTip(30000, $title, $msg, [System.Windows.Forms.ToolTipIcon]::Warning)
}

function Get-TunnelHost {
  try {
    $j = Invoke-RestMethod -Uri "http://127.0.0.1:7900/quicktunnel" -TimeoutSec 5
    if ($j.hostname -match '^[a-z0-9-]+\.trycloudflare\.com$') { return $j.hostname }
  } catch { }
  return $null
}

function Test-Link($hostname) {
  if (-not $hostname) { return $false }
  try {
    $r = Invoke-WebRequest -Uri "https://$hostname/" -TimeoutSec 20 -UseBasicParsing
    return $r.StatusCode -eq 200
  } catch { return $false }
}

function Test-Internet {
  try { $null = Invoke-WebRequest -Uri "https://www.cloudflare.com/cdn-cgi/trace" -TimeoutSec 10 -UseBasicParsing; return $true }
  catch { return $false }
}

Push-Location $root
$good = Get-TunnelHost
$fails = 0
Write-Log "Watching https://$good/ every $EverySeconds s. Log: $log"

try {
  while ($true) {
    $hostname = Get-TunnelHost
    if (Test-Link $hostname) {
      if ($good -and $hostname -ne $good) {
        Set-Clipboard -Value "https://$hostname/"
        Show-Alert "GoldenHour: the link changed" "New link (copied): https://$hostname/ . Send it to the organisers."
      }
      if ($fails -gt 0) { Write-Log "Link is back: https://$hostname/" }
      $good = $hostname
      $fails = 0
      Write-Log "OK  https://$hostname/"
    } else {
      $fails++
      Write-Log "Link check failed ($fails in a row)"
      if ($fails -ge 2) {
        if (-not (Test-Internet)) {
          Show-Alert "GoldenHour: no internet" "The laptop is offline, so the demo link is down. Reconnect the WiFi."
        } else {
          Write-Log "Internet is fine; starting any stopped services and restarting the tunnel"
          docker compose --profile tunnel up -d 2>&1 | ForEach-Object { Write-Log "  $_" }
          docker compose --profile tunnel restart tunnel 2>&1 | ForEach-Object { Write-Log "  $_" }
          Start-Sleep -Seconds 25
          $new = Get-TunnelHost
          if (Test-Link $new) {
            Set-Clipboard -Value "https://$new/"
            Show-Alert "GoldenHour: new demo link" "The old link died. New link (copied): https://$new/ . Send it to the organisers."
            $good = $new
            $fails = 0
          } else {
            Show-Alert "GoldenHour: link still down" "Restarting the tunnel did not help. Check that Docker Desktop is running."
          }
        }
      }
    }
    Start-Sleep -Seconds $EverySeconds
  }
} finally {
  $tray.Visible = $false
  $tray.Dispose()
  Pop-Location
}
