; Inno Setup script for the NEXUS host installer (Windows gaming PC).
; Build: iscc /DAgentVersion=0.1.0 installer\nexus-host.iss   (expects installer\nexus-host-agent.exe)
; The wizard asks for the NEXUS server URL and the one-time pairing code, then runs install.ps1
; in a visible PowerShell window so you can enter your Sunshine credentials there.

#ifndef AgentVersion
  #define AgentVersion "0.1.0"
#endif

[Setup]
AppId={{6C1E7D0B-7F1A-4E5B-9B4F-2C7F3B1A9E10}
AppName=NEXUS Host
AppVersion={#AgentVersion}
AppPublisher=NEXUS
DefaultDirName={autopf}\NEXUS
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=Output
OutputBaseFilename=NEXUS-Host-Setup-{#AgentVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=NEXUS Host

[Files]
Source: "nexus-host-agent.exe"; DestDir: "{app}\setup"; Flags: ignoreversion
Source: "install.ps1"; DestDir: "{app}\setup"; Flags: ignoreversion
Source: "uninstall.ps1"; DestDir: "{app}\setup"; Flags: ignoreversion

[Run]
Filename: "powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -NoExit -File ""{app}\setup\install.ps1"" -Server ""{code:GetServer}"" -Code ""{code:GetCode}"" {code:GetGatewayArgs}"; \
  StatusMsg: "Setting up NEXUS (follow the PowerShell window)..."; Flags: waituntilterminated

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\setup\uninstall.ps1"""; \
  Flags: runhidden waituntilterminated; RunOnceId: "RemoveNexusAgent"

[Code]
var
  ServerPage: TInputQueryWizardPage;
  GatewayPage: TInputQueryWizardPage;
  TunnelPage: TInputOptionWizardPage;

procedure InitializeWizard;
begin
  ServerPage := CreateInputQueryPage(wpWelcome, 'Connect to NEXUS',
    'Open NEXUS > My PCs > Add a PC, then Create pairing code.',
    'The code works once and expires after 10 minutes.');
  ServerPage.Add('NEXUS address (https://...):', False);
  ServerPage.Add('Pairing code (ABCD-EFGH):', False);

  TunnelPage := CreateInputOptionPage(ServerPage.ID, 'How friends reach this PC',
    'The stream gateway must be reachable over https.',
    'Pick how TLS is provided. You can change this later with "nexus-host-agent configure".', True, False);
  TunnelPage.Add('Port forward with my own certificate files');
  TunnelPage.Add('A tunnel or reverse proxy handles https (e.g. Cloudflare Tunnel)');
  TunnelPage.Add('Set this up later');
  TunnelPage.SelectedValueIndex := 2;

  GatewayPage := CreateInputQueryPage(TunnelPage.ID, 'Stream gateway',
    'Public https address of this PC and, for port forwarding, the certificate files.', '');
  GatewayPage.Add('Public URL (https://pc.example.net:8443):', False);
  GatewayPage.Add('Certificate file (PEM, port forward only):', False);
  GatewayPage.Add('Private key file (PEM, port forward only):', False);
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = GatewayPage.ID) and (TunnelPage.SelectedValueIndex = 2);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = ServerPage.ID then begin
    if Pos('https://', Lowercase(Trim(ServerPage.Values[0]))) <> 1 then begin
      MsgBox('The NEXUS address must start with https://', mbError, MB_OK); Result := False;
    end else if Length(Trim(ServerPage.Values[1])) < 8 then begin
      MsgBox('Enter the pairing code shown in My PCs.', mbError, MB_OK); Result := False;
    end;
  end;
  if (CurPageID = GatewayPage.ID) then begin
    if Pos('https://', Lowercase(Trim(GatewayPage.Values[0]))) <> 1 then begin
      MsgBox('The public URL must start with https://', mbError, MB_OK); Result := False;
    end else if (TunnelPage.SelectedValueIndex = 0) and
      (not FileExists(Trim(GatewayPage.Values[1])) or not FileExists(Trim(GatewayPage.Values[2]))) then begin
      MsgBox('Choose existing certificate and key files.', mbError, MB_OK); Result := False;
    end;
  end;
end;

function Clean(S: String): String;
begin
  Result := Trim(S);
  StringChangeEx(Result, '"', '', True);
end;

function GetServer(Param: String): String; begin Result := Clean(ServerPage.Values[0]); end;
function GetCode(Param: String): String; begin Result := Clean(ServerPage.Values[1]); end;

function GetGatewayArgs(Param: String): String;
begin
  Result := '';
  case TunnelPage.SelectedValueIndex of
    0: Result := '-PublicUrl "' + Clean(GatewayPage.Values[0]) + '" -CertFile "' + Clean(GatewayPage.Values[1]) + '" -KeyFile "' + Clean(GatewayPage.Values[2]) + '"';
    1: Result := '-PublicUrl "' + Clean(GatewayPage.Values[0]) + '" -BehindTlsProxy';
  end;
end;
