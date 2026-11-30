# 一键启动：先读 .env，再启动服务
# 用法： .\start.ps1
# 若 PowerShell 禁止执行脚本： powershell -ExecutionPolicy Bypass -File .\start.ps1

$ErrorActionPreference = 'Stop'
$envFile = Join-Path $PSScriptRoot '.env'

if (Test-Path $envFile) {
    Get-Content $envFile -Encoding UTF8 | ForEach-Object {
        $line = $_.Trim()
        if ($line -eq '' -or $line.StartsWith('#')) { return }
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $name = $matches[1]
            $value = $matches[2].Trim().Trim('"').Trim("'")
            if ($value -ne '') { Set-Item -Path "env:$name" -Value $value }
        }
    }
    Write-Host "[env] 已加载 .env" -ForegroundColor DarkGray
} else {
    Write-Host "[env] 未找到 .env（AI 功能将不可用），可参考 .env.example 创建" -ForegroundColor Yellow
}

if ([string]::IsNullOrWhiteSpace($env:DB_PASS) -and [string]::IsNullOrWhiteSpace($env:REQUIRE_DB)) {
    $env:REQUIRE_DB = '0'
    Write-Host "[提示] 未配置数据库密码，自动以免数据库预览模式 (REQUIRE_DB=0) 启动" -ForegroundColor Yellow
}

if ([string]::IsNullOrWhiteSpace($env:LLM_API_KEY)) {
    Write-Host "[提示] LLM_API_KEY 为空：推演会退回规则版，AI 顾问不可用" -ForegroundColor Yellow
} else {
    Write-Host "[ok] LLM 已配置: $env:LLM_MODEL" -ForegroundColor Green
}

node (Join-Path $PSScriptRoot 'server.js')