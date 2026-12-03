#!/bin/sh
# Downloads one NuGet Graft from the Graftcode project registry into /out (run inside the .NET SDK image).
# Used by scripts/fetch-grafts.ps1. Env: REG (registry URL), PKG_ID, VER.
set -e
mkdir -p /tmp/fetch && cd /tmp/fetch
dotnet new console -o app -n app >/dev/null 2>&1
cd app
dotnet nuget add source "$REG" -n graft >/dev/null
dotnet add package "$PKG_ID" -v "$VER" >/dev/null
PKG=$(find /root/.nuget/packages -maxdepth 1 -iname "$PKG_ID")
cp "$PKG/$VER/"*.nupkg /out/
ls /out
