$ErrorActionPreference = 'Stop'

$configPath = Join-Path $env:LOCALAPPDATA 'glados-checkin\auto-config.json'
if (-not (Test-Path $configPath)) {
    throw '未找到 auto-config.json，请先运行 setup.cmd'
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw '未找到 node.exe，请先安装 Node.js（https://nodejs.org/）'
}
$nodePath = $node.Source
$toolDir = $PSScriptRoot
$vbsPath = Join-Path $toolDir 'run_hidden.vbs'

# 生成隐藏控制台的 VBS 启动器（Chrome 窗口本身仍会显示）
$vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$toolDir"
nodePath = "$nodePath"
cmd = Chr(34) & nodePath & Chr(34) & " auto_checkin.js"
shell.Run cmd, 0, False
"@
[System.IO.File]::WriteAllText($vbsPath, $vbs, [System.Text.Encoding]::ASCII)

$taskName = 'GLaDOS Auto Checkin'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`""
$trigger = New-ScheduledTaskTrigger -Daily -At '09:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

Write-Host ''
Write-Host "计划任务已创建：$taskName" -ForegroundColor Green
Write-Host '运行时间：每天 09:00（仅当前用户已登录时运行；错过会在下次可用时补跑）'
Write-Host "日志文件：$(Join-Path $env:LOCALAPPDATA 'glados-checkin\auto-checkin.log')"
Write-Host ''
Write-Host '提示：Turnstile 需要正常可见的 Chrome 窗口，任务运行时浏览器会弹出约 10-20 秒后自动关闭。'
Write-Host '如需修改时间，可在“任务计划程序”中编辑该任务，或修改 install_task.ps1 里的 -At 后重新运行。'
Write-Host ''

$answer = Read-Host '是否立即运行一次测试？(Y/N)'
if ($answer -match '^[Yy]') {
    Start-ScheduledTask -TaskName $taskName
    Write-Host '已启动任务。浏览器窗口会自动打开并关闭，请勿手动关闭。'
}
