$ErrorActionPreference = 'Stop'

function Unprotect-Secure([System.Security.SecureString]$secure) {
    if ($null -eq $secure) { return '' }
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Protect-Secret([string]$plain) {
    if ([string]::IsNullOrEmpty($plain)) { return '' }
    $secure = ConvertTo-SecureString $plain -AsPlainText -Force
    return ConvertFrom-SecureString $secure
}

$configDir = Join-Path $env:LOCALAPPDATA 'glados-checkin'
$configPath = Join-Path $configDir 'auto-config.json'

Write-Host ''
Write-Host '=== GLaDOS 自动签到配置向导 ===' -ForegroundColor Cyan
Write-Host 'IMAP 授权码和 PushPlus Token 会用 Windows DPAPI 加密保存，只有当前 Windows 用户能解密。'
Write-Host ''

$email = Read-Host 'GLaDOS 邮箱 [zijian_yang@yeah.net]'
if ([string]::IsNullOrWhiteSpace($email)) { $email = 'zijian_yang@yeah.net' }

$imapHost = Read-Host 'IMAP 服务器 [imap.yeah.net]'
if ([string]::IsNullOrWhiteSpace($imapHost)) { $imapHost = 'imap.yeah.net' }

$imapPortText = Read-Host 'IMAP 端口 [993]'
if ([string]::IsNullOrWhiteSpace($imapPortText)) { $imapPortText = '993' }
$imapPort = 0
if (-not [int]::TryParse($imapPortText, [ref]$imapPort)) {
    throw 'IMAP 端口必须是数字'
}

$authSecure = Read-Host '邮箱 IMAP 授权码（输入不显示）' -AsSecureString
$authCode = Unprotect-Secure $authSecure
if ([string]::IsNullOrWhiteSpace($authCode)) {
    throw 'IMAP 授权码不能为空'
}

$pushSecure = Read-Host 'PushPlus Token（可选，输入不显示；直接回车跳过）' -AsSecureString
$pushToken = Unprotect-Secure $pushSecure

$config = [ordered]@{
    email       = $email
    imapHost    = $imapHost
    imapPort    = $imapPort
    imapAuthEnc = Protect-Secret $authCode
    pushplusEnc = Protect-Secret $pushToken
    createdAt   = (Get-Date).ToString('o')
}

New-Item -ItemType Directory -Force -Path $configDir | Out-Null
$json = $config | ConvertTo-Json
[System.IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding($false)))

# 清理明文
$authCode = $null
$pushToken = $null
[System.GC]::Collect()

Write-Host ''
Write-Host "配置已保存：$configPath" -ForegroundColor Green

$nodeModules = Join-Path $PSScriptRoot 'node_modules'
if (Test-Path $nodeModules) {
    Write-Host ''
    Write-Host '正在测试 IMAP 连接（只读，不会发信）...' -ForegroundColor Cyan
    & node (Join-Path $PSScriptRoot 'auto_checkin.js') --test-imap
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'IMAP 测试失败，请检查邮箱地址、IMAP 服务器和授权码。' -ForegroundColor Yellow
    }
} else {
    Write-Host '未找到 node_modules，请先运行 setup.cmd（会自动安装依赖）。' -ForegroundColor Yellow
}
