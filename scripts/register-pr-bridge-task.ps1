<#
.SYNOPSIS
	Installs the PR bridge (bridge/main.js) as a logon task of the current user, or removes it.
.DESCRIPTION
	The bridge reads cerebro's pull request lists with the user's own Bitbucket, Jira and Azure sign-ins, which the
	Switchboard service does not have. The task starts it at logon and every 5 minutes after; a start while it runs is
	ignored, so the repeats only bring back a bridge that stopped. Run it again after a change to bridge/package.json.
	A change to the bridge's own code needs only -Restart.
.PARAMETER Remove
	Stops the bridge and removes the task.
.PARAMETER Restart
	Stops the running bridge and starts it again, with nothing re-registered.
#>
param([switch]$Remove, [switch]$Restart)
$ErrorActionPreference = "Stop"

$TaskName = "SwitchboardPrBridge"
$AppDir = Split-Path -Parent $PSScriptRoot
$Main = Join-Path $AppDir "bridge\main.js"

# Ending the task ends conhost, not always the node under it, so the bridge itself is found by its command line.
function Stop-Bridge {
	Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
	Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
		Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Main) } |
		ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
	Stop-Bridge
	Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
	Write-Host "Removed $TaskName."
	return
}
if ($Restart) {
	Stop-Bridge
	Start-ScheduledTask -TaskName $TaskName
	Write-Host "Restarted $TaskName."
	return
}

$Node = (Get-Command node -ErrorAction Stop).Source
Push-Location (Join-Path $AppDir "bridge")
try {
	npm ci --no-audit --no-fund
	if ($LASTEXITCODE -ne 0) { throw "npm ci failed ($LASTEXITCODE)" }
} finally {
	Pop-Location
}

$User = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless `"$Node`" `"$Main`"" -WorkingDirectory $AppDir
$logon = New-ScheduledTaskTrigger -AtLogOn -User $User
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
	-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Stop-Bridge
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $logon, $repeat -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started $TaskName for $User. Log: $AppDir\logs\pr-bridge.log"
