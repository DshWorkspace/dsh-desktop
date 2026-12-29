param([switch]$StageOnly, [switch]$PublishOnly)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$env:CARGO_TARGET_DIR = Join-Path $PWD 'src-tauri\target'
$env:TEMP = $env:TMP = (New-Item -ItemType Directory -Force '.runtime\tmp').FullName
$target = 'x86_64-pc-windows-msvc'
$flags = @('--locked', '--release', '--manifest-path', 'src-tauri\Cargo.toml', '--target', $target)
$stage = Join-Path $env:CARGO_TARGET_DIR "$target\release\dsh-desktop.exe"
if (!$PublishOnly) {
    cargo.exe test @flags
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    cargo.exe build @flags
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if ($StageOnly) { return }

$portable = (New-Item -ItemType Directory -Force 'artifacts\DSH Desktop').FullName
$exe = Join-Path $portable 'DSH Desktop.exe'
$old = Join-Path $PWD '.runtime\previous.old'
Copy-Item -LiteralPath $stage -Destination "$exe.new" -Force
# Windows can keep the running image mapped after a rename. Never terminate it to update the package.
if (Test-Path -LiteralPath $exe) {
    Move-Item -LiteralPath $exe -Destination $old -Force
}
try {
    Move-Item -LiteralPath "$exe.new" -Destination $exe
} catch {
    if (Test-Path -LiteralPath $old) { Move-Item -LiteralPath $old -Destination $exe }
    throw
}
Compress-Archive -LiteralPath $exe -DestinationPath 'artifacts\dsh-desktop-windows-x64.zip' -Force
Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
Write-Output $exe
