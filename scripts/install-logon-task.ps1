<#
.SYNOPSIS
  Registers a per-user Scheduled Task that starts the Workhub supervisor at logon.
.DESCRIPTION
  By default the task runs the supervisor headless via `conhost.exe --headless`. Pass -Hidden
  to use a hidden PowerShell window instead. Neither variant pops a visible console.
#>
param(
	[string]$TaskName = "Workhub",
	[int]$Port = 7788,
	# Working dir of the host: pi keys sessions by cwd, so keep the one `npm start` used.
	[string]$Cwd = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
	[string]$NodePath = (Get-Command node).Source,
	[switch]$Hidden,
	[switch]$DryRun
)

$mainScript = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")).Path "src\supervisor\main.ts"
if (-not (Test-Path $mainScript)) {
	throw "supervisor entry point not found: $mainScript"
}

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

function Quote-PS([string]$s) {
	"'" + $s.Replace("'", "''") + "'"
}

if ($Hidden) {
	$actionExe = "powershell.exe"
	$actionArgs = "-NoProfile -WindowStyle Hidden -Command `"& $(Quote-PS $NodePath) $(Quote-PS $mainScript) --port $Port`""
} else {
	$actionExe = "conhost.exe"
	$actionArgs = "--headless `"$NodePath`" `"$mainScript`" --port $Port"
}

Write-Host "Task name:     $TaskName"
Write-Host "Action:        $actionExe $actionArgs"
Write-Host "Working dir:   $Cwd"
Write-Host "Trigger:       at logon for $me"
Write-Host "Run level:     Limited"

if ($DryRun) {
	Write-Host "`n-DryRun set; nothing registered."
	return
}

$action = New-ScheduledTaskAction -Execute $actionExe -Argument $actionArgs -WorkingDirectory $Cwd
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$settings = New-ScheduledTaskSettingsSet `
	-ExecutionTimeLimit ([TimeSpan]::Zero) `
	-AllowStartIfOnBatteries `
	-DontStopIfGoingOnBatteries `
	-RestartCount 3 `
	-RestartInterval (New-TimeSpan -Minutes 1) `
	-MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

Write-Host "`nRegistered scheduled task '$TaskName'."
