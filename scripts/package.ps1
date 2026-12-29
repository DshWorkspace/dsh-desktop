$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$env:CARGO_TARGET_DIR = Join-Path $PWD 'src-tauri\target'
$env:TEMP = $env:TMP = (New-Item -ItemType Directory -Force '.runtime\tmp').FullName
$target = 'x86_64-pc-windows-msvc'
$flags = @('--locked', '--release', '--manifest-path', 'src-tauri\Cargo.toml', '--target', $target)
cargo.exe test @flags
if ($LASTEXITCODE) { exit $LASTEXITCODE }
cargo.exe build @flags
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$portable = (New-Item -ItemType Directory -Force 'artifacts\DSH Desktop').FullName
$exe = Join-Path $portable 'DSH Desktop.exe'
Copy-Item "$env:CARGO_TARGET_DIR\$target\release\dsh-desktop.exe" $exe -Force
Compress-Archive -LiteralPath $exe -DestinationPath 'artifacts\dsh-desktop-windows-x64.zip' -Force
Write-Output $exe
