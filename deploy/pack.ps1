# Build the FxGuard deployment tarball.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\pack.ps1
#
# Output: deploy\fxguard-pkg.tar.gz  (runtime only: no videos, no screenshots, no temp dirs)
# ASCII-only on purpose: Windows PowerShell 5.1 misreads UTF-8 scripts without a BOM.

$ErrorActionPreference = 'Stop'

$root  = Split-Path -Parent $PSScriptRoot
$out   = Join-Path $PSScriptRoot 'fxguard-pkg.tar.gz'
$stage = Join-Path $env:TEMP ('fxstage-' + [guid]::NewGuid().ToString('N').Substring(0, 8))

Write-Host '[1/4] stage'
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$include = @('server.js', 'package.json', 'package-lock.json', 'README.md',
             'lib', 'app', 'data', 'agentarts', 'eval', 'docs')
foreach ($item in $include) {
    $src = Join-Path $root $item
    if (Test-Path $src) { Copy-Item $src -Destination $stage -Recurse -Force }
}

Write-Host '[2/4] strip non-runtime files'
Remove-Item (Join-Path $stage 'app\.hallmark') -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $stage 'app\test\report.json') -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $stage 'app\.gitignore') -Force -ErrorAction SilentlyContinue

# Ship node_modules so the server can run without npm access.
$nmSrc = Join-Path $root 'node_modules'
if (Test-Path $nmSrc) {
    $nmDst = Join-Path $stage 'node_modules'
    New-Item -ItemType Directory -Force -Path $nmDst | Out-Null
    Get-ChildItem $nmSrc -Directory | ForEach-Object {
        Copy-Item $_.FullName -Destination $nmDst -Recurse -Force
    }
    Write-Host '      node_modules included'
}

Write-Host '[3/4] tar.gz'
if (Test-Path $out) { Remove-Item $out -Force }
& tar -czf $out -C $stage .
if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
Write-Host ('      -> ' + $out + '  (' + [math]::Round((Get-Item $out).Length / 1KB, 1) + ' KB)')

Write-Host '[4/4] cleanup'
Remove-Item $stage -Recurse -Force

Write-Host ''
Write-Host 'Next (replace HOST / KEY):'
Write-Host ('  scp -i KEY "' + $out + '" root@HOST:/tmp/fxguard-pkg.tar.gz')
Write-Host ('  scp -i KEY "' + (Join-Path $PSScriptRoot 'install.sh') + '" root@HOST:/tmp/fxguard-install.sh')
Write-Host '  ssh -i KEY root@HOST "bash /tmp/fxguard-install.sh --port 8200"'
