# NEXUS Guest: a separate, standard (non-admin) Windows account that view-and-run-only players use
# for their turn, so they never see your files and can't undo the folder lock.
#
#   powershell -ExecutionPolicy Bypass -File .\install-guest-account.ps1          set up (run twice, see below)
#   powershell -ExecutionPolicy Bypass -File .\install-guest-account.ps1 -Remove  turn it off
#
# You choose the account's password yourself; it's never saved by NEXUS.
param([switch]$Remove, [string]$User = 'NEXUSGuest')
$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-User', $User)
    if ($Remove) { $argList += '-Remove' }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait
    exit
}

$data = Join-Path $env:ProgramData 'NEXUS'
$bin = Join-Path $env:ProgramFiles 'NEXUS'
$cfgFile = Join-Path $data 'guest.json'
$agentTask = 'NEXUS Host Agent'

function Restart-Agent {
    if (Get-ScheduledTask -TaskName $agentTask -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $agentTask -ErrorAction SilentlyContinue
        Start-Sleep 2
        Start-ScheduledTask -TaskName $agentTask
        Write-Host 'Restarted the NEXUS host agent.'
    }
}

if ($Remove) {
    foreach ($t in 'Switch to guest', 'Switch to owner') { Unregister-ScheduledTask -TaskPath '\NEXUS\' -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $cfgFile -Force -ErrorAction SilentlyContinue
    Restart-Agent
    Write-Host 'The guest account is no longer used. View-and-run-only players will play on your account with your folders locked.'
    if ((Read-Host "Also delete the Windows account $User? (y/N)") -eq 'y') { Remove-LocalUser -Name $User; Write-Host "Deleted $User." }
    exit
}

# 1. The account: a member of Users only, never Administrators.
$acct = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
if (-not $acct) {
    Write-Host "Creating the Windows account $User (NEXUS Guest)."
    do {
        $p1 = Read-Host 'Choose a password for NEXUS Guest' -AsSecureString
        $p2 = Read-Host 'Type it again' -AsSecureString
        $same = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p1)) -ceq [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p2))
        if (-not $same) { Write-Host 'They did not match. Try again.' -ForegroundColor Yellow }
    } until ($same)
    $acct = New-LocalUser -Name $User -FullName 'NEXUS Guest' -Description 'Used by NEXUS for view-and-run-only players' -Password $p1 -PasswordNeverExpires -UserMayNotChangePassword
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $User
}
$admins = Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $acct.SID }
if ($admins) { throw "$User is an administrator. Remove it from Administrators first; NEXUS Guest must be a standard account." }

# 2. The two fixed switch tasks, run as SYSTEM, startable only by administrators.
New-Item -ItemType Directory -Force -Path $bin | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'installer\nexus-switch-session.ps1') -Destination $bin -Force
$script = Join-Path $bin 'nexus-switch-session.ps1'
$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
foreach ($to in 'guest', 'owner') {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`" -To $to"
    Register-ScheduledTask -TaskPath '\NEXUS\' -TaskName "Switch to $to" -Action $action -Principal $principal -Settings $settings -Force | Out-Null
}

# 3. Your account is the one the host agent runs as.
$owner = (Get-ScheduledTask -TaskName $agentTask -ErrorAction SilentlyContinue).Principal.UserId
if (-not $owner) { $owner = $env:USERNAME }
$owner = $owner.Split('\')[-1]

# 4. The guest's profile exists only after its first sign-in.
$guestHome = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $acct.SID.Value }).LocalPath
if (-not $guestHome) {
    Write-Host ''
    Write-Host 'Almost done. NEXUS Guest needs to sign in once:' -ForegroundColor Cyan
    Write-Host '  1. Press Ctrl+Alt+Del and choose Switch user, then sign in as NEXUS Guest.'
    Write-Host '  2. Once its desktop appears, switch back to your account (Ctrl+Alt+Del, Switch user). Do NOT sign it out.'
    Write-Host '  3. Run this script again to finish.'
    exit
}
New-Item -ItemType Directory -Force -Path $data | Out-Null
@{ user = $User; owner = $owner; profile = $guestHome } | ConvertTo-Json | Set-Content -LiteralPath $cfgFile -Encoding UTF8
Restart-Agent
Write-Host ''
Write-Host 'NEXUS Guest is ready.' -ForegroundColor Green
Write-Host 'View-and-run-only players now play on the NEXUS Guest account. After a restart, sign in to'
Write-Host 'NEXUS Guest once and switch back to your account, or their sessions will not start.'
