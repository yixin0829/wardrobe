# Registers a logon task that builds and serves Wardrobe on 127.0.0.1:4173.
# Tailscale Serve then publishes that port to the tailnet (see docs/tailscale.md).
$root = Split-Path $PSScriptRoot -Parent
$command = "Set-Location '$root'; npm run serve *> '$root\data\server.log'"
# A headless console has no window. With -WindowStyle Hidden, PowerShell's console
# flashes up at logon and can keep keyboard focus while hidden; stray keys then reach
# vite preview ("q" + Enter quits it, Ctrl+C kills it).
$action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless powershell.exe -NoProfile -Command `"$command`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "Wardrobe" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName "Wardrobe"
