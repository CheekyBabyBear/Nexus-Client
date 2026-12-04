# Runs as SYSTEM from the fixed tasks "\NEXUS\Switch to guest" and "\NEXUS\Switch to owner"
# (registered by install-guest-account.ps1). Connects that account's signed-in session to the
# screen, so the stream shows it. Takes no input other than the target name.
param([Parameter(Mandatory)][ValidateSet('guest', 'owner')][string]$To)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'NEXUS'
$resultFile = Join-Path $dir 'switch-result.json'

function Write-Result([bool]$ok, [string]$err) {
    $r = @{ to = $To; ok = $ok; error = $err; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 1000.0 }
    $tmp = "$resultFile.tmp"
    ($r | ConvertTo-Json -Compress) | Set-Content -LiteralPath $tmp -Encoding ASCII
    Move-Item -LiteralPath $tmp -Destination $resultFile -Force
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NexusWts {
    [StructLayout(LayoutKind.Sequential)]
    struct SESSION_INFO { public int SessionId; public IntPtr WinStationName; public int State; }
    [DllImport("wtsapi32.dll", SetLastError = true)]
    static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr info, out int count);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    static extern bool WTSQuerySessionInformation(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr p);
    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WTSConnectSession(int logonId, int targetLogonId, string password, bool wait);
    [DllImport("kernel32.dll")]
    public static extern int WTSGetActiveConsoleSessionId();

    static string Query(int session, int cls) {
        IntPtr buf; int n;
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, cls, out buf, out n)) return "";
        try { return Marshal.PtrToStringAnsi(buf) ?? ""; } finally { WTSFreeMemory(buf); }
    }
    // Returns the session id of the given user (local account), or -1.
    public static int Find(string user) {
        IntPtr info; int count;
        if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out info, out count)) return -1;
        try {
            int size = Marshal.SizeOf(typeof(SESSION_INFO));
            for (int i = 0; i < count; i++) {
                var s = (SESSION_INFO)Marshal.PtrToStructure(new IntPtr(info.ToInt64() + i * size), typeof(SESSION_INFO));
                if (s.SessionId == 0) continue;
                if (string.Equals(Query(s.SessionId, 5), user, StringComparison.OrdinalIgnoreCase)) return s.SessionId; // 5 = WTSUserName
            }
        } finally { WTSFreeMemory(info); }
        return -1;
    }
    public static string Connect(int session) {
        int console = WTSGetActiveConsoleSessionId();
        if (console == session) return null;
        if (WTSConnectSession(session, console, "", true)) return null;
        return "WTSConnectSession failed (" + Marshal.GetLastWin32Error() + ")";
    }
}
'@

try {
    $cfg = Get-Content -LiteralPath (Join-Path $dir 'guest.json') -Raw | ConvertFrom-Json
    $user = if ($To -eq 'guest') { $cfg.user } else { $cfg.owner }
    if (-not $user) { throw "guest.json has no $To account" }
    $id = [NexusWts]::Find($user)
    if ($id -lt 0) {
        if ($To -eq 'guest') { throw "NEXUS Guest is not signed in. Sign in to it once (Switch user), then switch back." }
        throw "$user is not signed in."
    }
    $err = [NexusWts]::Connect($id)
    if ($err) { throw $err }
    Write-Result $true ''
} catch {
    Write-Result $false ($_.Exception.Message)
    exit 1
}
