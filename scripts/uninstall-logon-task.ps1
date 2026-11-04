<#
.SYNOPSIS
  Removes the per-user Scheduled Task created by install-logon-task.ps1.
#>
param(
	[string]$TaskName = "Workhub"
)

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -eq $task) {
	Write-Host "No scheduled task named '$TaskName' found."
	return
}

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed scheduled task '$TaskName'."
