<#
.SYNOPSIS
  Downloads the Graft packages GoldenHour's systems use to call each other, from your Graftcode registry.

.DESCRIPTION
  Every gateway started with --projectKey publishes generated packages ("Grafts") of its module to the
  project's registry. This repository already contains the ones it needs (services/*/grafts, web/grafts),
  so run this only after changing a module's public methods, then rebuild:
      docker compose up -d --build
      npm --prefix web install

  -Check downloads into a temporary folder and only reports whether the registry's packages differ from
  the copies in the repository.

  Reads GRAFT_REGISTRY from .env and never prints it. Needs Python 3.12 (py launcher), npm and Docker.
#>
param([switch]$Check)

$ErrorActionPreference = "Continue"   # native tools write progress to stderr; exit codes are checked instead
$root = Split-Path -Parent $PSScriptRoot

# Which Graft each system uses, and where the repository keeps it.
$pipGrafts   = @("graft-maven-dispatch108==1.0.0", "graft-nuget-hospitalnetwork==1.1.0", "graft-npm-traffic-signals==1.1.0",
               "graft-pypi-goldenhour-routing==1.0.0")
$npmGrafts   = @("@graft/pypi-goldenhour-command@1.2.0", "@graft/nuget-hospitalnetwork@1.1.0", "@graft/npm-traffic-signals@1.1.0")
$nugetGrafts = @(@{ Id = "graft.pypi.goldenhour-command"; Version = "1.2.0" })
$pipDir   = Join-Path $root "services\command-python\grafts"          # Python engine -> Java, .NET, Node.js, road routing
$npmDir   = Join-Path $root "web\grafts"                              # browser -> Python, .NET, Node.js
$nugetDir = Join-Path $root "services\hospital-dotnet\HospitalNetwork\grafts"   # .NET -> Python

$line = Get-Content (Join-Path $root ".env") -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*GRAFT_REGISTRY\s*=' } | Select-Object -First 1
$registry = if ($line) { ($line -replace '^\s*GRAFT_REGISTRY\s*=\s*', '').Trim().Trim('"').TrimEnd('/') } else { "" }
if (-not $registry) { Write-Error "Set GRAFT_REGISTRY in .env first (see .env.example)."; exit 1 }
$registryId = $registry -replace '^https://grft\.dev/', ''
function Hide([string]$text) { return $text.Replace($registryId, "<registry>") }

if ($Check) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("grafts-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
  $pipOut = New-Item -ItemType Directory -Force (Join-Path $tmp "pip")
  $npmOut = New-Item -ItemType Directory -Force (Join-Path $tmp "npm")
  $nugetOut = New-Item -ItemType Directory -Force (Join-Path $tmp "nuget")
} else {
  $pipOut = $pipDir; $npmOut = $npmDir; $nugetOut = $nugetDir
}
$failed = $false

foreach ($p in $pipGrafts) {
  Write-Host "pip    $p"
  $log = & py -3.12 -m pip download --no-deps --no-cache-dir --dest "$pipOut" --index-url "https://grft.dev/simple/$registryId" $p 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Write-Host (Hide $log) -ForegroundColor Red; $failed = $true }
}

Push-Location $npmOut
foreach ($p in $npmGrafts) {
  Write-Host "npm    $p"
  $log = & npm.cmd pack $p --registry $registry 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Write-Host (Hide $log) -ForegroundColor Red; $failed = $true }
}
Pop-Location

foreach ($g in $nugetGrafts) {
  Write-Host "nuget  $($g.Id) $($g.Version)"
  $scripts = (Join-Path $root "scripts") -replace '\\', '/'
  $out = "$nugetOut" -replace '\\', '/'
  $log = & docker run --rm -e "REG=$registry" -e "PKG_ID=$($g.Id)" -e "VER=$($g.Version)" -v "${scripts}:/scripts:ro" -v "${out}:/out" `
    mcr.microsoft.com/dotnet/sdk:8.0 sh /scripts/fetch-nuget-graft.sh 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Write-Host (Hide $log) -ForegroundColor Red; $failed = $true }
}

# The registry rebuilds packages whenever a gateway starts, so archives differ byte for byte (timestamps,
# NuGet's random .psmdcp name). Compare the files inside them instead.
function Get-Contents([string]$archive) {
  $dir = Join-Path ([IO.Path]::GetTempPath()) ("graft-x-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Force $dir | Out-Null
  & tar.exe -xf "$archive" -C "$dir" 2>$null
  $digest = Get-ChildItem $dir -Recurse -File |
    Where-Object { $_.Extension -ne ".psmdcp" -and $_.Name -ne ".rels" } |
    ForEach-Object { $_.FullName.Substring($dir.Length) + "=" + (Get-FileHash $_.FullName).Hash } | Sort-Object
  Remove-Item -Recurse -Force $dir
  return ($digest -join "`n")
}

if ($Check) {
  foreach ($pair in @(@($pipOut, $pipDir), @($npmOut, $npmDir), @($nugetOut, $nugetDir))) {
    foreach ($f in Get-ChildItem $pair[0] -File) {
      $mine = Join-Path $pair[1] $f.Name
      $state = if (-not (Test-Path $mine)) { "new (not in the repository)" }
               elseif ((Get-Contents $mine) -eq (Get-Contents $f.FullName)) { "same as the repository" }
               else { "CHANGED: run without -Check to update" }
      Write-Host ("  {0,-58} {1}" -f $f.Name, $state)
    }
  }
  Remove-Item -Recurse -Force $tmp
}

if ($failed) { Write-Host "Some packages could not be downloaded (see above)." -ForegroundColor Red; exit 1 }
Write-Host "Done."
