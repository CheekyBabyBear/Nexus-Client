# Lets NEXUS send emails (password reset links) through a Gmail account, for free.
#
# Before running this:
#   1. Use a Gmail account made for NEXUS (recommended, e.g. nexus-client.something@gmail.com), because
#      everyone who resets a password sees this address as the sender.
#   2. Turn on 2-Step Verification for that account: https://myaccount.google.com/security
#   3. Create an app password: https://myaccount.google.com/apppasswords (name it NEXUS). Google shows
#      16 letters. That's what this script asks for, not the account's normal password.
#
#   powershell -ExecutionPolicy Bypass -File .\set-email.ps1
#
# Other providers: run with -SmtpHost and -Port (465 = SSL). The password is stored only in deploy\.env.pc.
param([string]$SmtpHost = 'smtp.gmail.com', [int]$Port = 465)
$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot
$envFile = Join-Path $repo 'deploy\.env.pc'
if (-not (Test-Path -LiteralPath $envFile)) { throw "Can't find $envFile. Run this from your NEXUS folder after setup." }

$address = (Read-Host 'Gmail address NEXUS should send from').Trim()
if ($address -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { throw "That doesn't look like an email address." }
$secure = Read-Host 'App password (16 letters; spaces are fine)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $pass = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) -replace '\s', '' } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($SmtpHost -eq 'smtp.gmail.com' -and $pass.Length -ne 16) { throw "A Gmail app password is 16 letters; that was $($pass.Length). Create one at https://myaccount.google.com/apppasswords" }

$scheme = if ($Port -eq 465) { 'smtps' } else { 'smtp' }
$url = "${scheme}://$([uri]::EscapeDataString($address)):$([uri]::EscapeDataString($pass))@${SmtpHost}:$Port"
$from = "NEXUS <$address>"

# Replace (or add) SMTP_URL and MAIL_FROM, keeping every other line as it is.
$lines = @(Get-Content -LiteralPath $envFile | Where-Object { $_ -notmatch '^\s*(SMTP_URL|MAIL_FROM)\s*=' })
$lines += "SMTP_URL=$url"
$lines += "MAIL_FROM=$from"
Set-Content -LiteralPath $envFile -Value $lines -Encoding ASCII
Remove-Variable pass, url -ErrorAction SilentlyContinue
Write-Host "Saved the email settings in $envFile"

Write-Host 'Restarting the NEXUS server so it picks them up...'
Push-Location $repo
try {
  docker compose -f deploy\docker-compose.pc.yml --env-file deploy\.env.pc up -d server
  if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed' }
  Start-Sleep 8
  $log = docker compose -f deploy\docker-compose.pc.yml --env-file deploy\.env.pc logs --since 1m server 2>&1 | Select-String '\[mail\]'
} finally { Pop-Location }
if ($log -match 'SMTP ready') {
  Write-Host 'Email works: Gmail accepted the login. Try "Forgot password?" on the sign-in page.' -ForegroundColor Green
} elseif ($log -match 'login failed') {
  Write-Host "Gmail refused the login: $log" -ForegroundColor Red
  Write-Host 'Check the address and create a new app password, then run this again.'
} else {
  Write-Host 'Server restarted. If reset emails still do not arrive, check: docker compose -f deploy\docker-compose.pc.yml --env-file deploy\.env.pc logs server' -ForegroundColor Yellow
}
