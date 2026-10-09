# Registers a logon task that builds and serves Wardrobe on 127.0.0.1:4173.
# Tailscale Serve then publishes that port to the tailnet (see docs/tailscale.md).
$root = Split-Path $PSScriptRoot -Parent
$command = "Set-Location '$root'; npm run serve *> '$root\data\server.log'"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -Command `"$command`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "Wardrobe" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName "Wardrobe"
