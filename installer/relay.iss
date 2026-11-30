; Inno Setup script for the Relay Windows installer.
; Built by .github/workflows/windows.yml:
;   iscc /DAppVersion=1.0.18 installer\relay.iss
;
; What it does:
;  - installs the Relay Windows app (relay-desktop.exe, which runs the server
;    and sits in the tray) and the relay.exe command-line tool to Program Files\Relay
;  - installs the bundled skills (server\skills, e.g. PCB design) to Program Files\Relay\skills
;  - Start menu: "Relay" (the app) and "Relay data folder"; optional desktop
;    icon and start-with-Windows (starts minimised to the tray)
;  - adds a firewall rule that lets only Tailscale addresses (100.64.0.0/10)
;    reach port 8765; nothing is opened to the internet or the local network
;  - points you to Tailscale if it isn't installed
;  - starts Relay at the end. On first start Relay finds your GPU, downloads the
;    matching llama.cpp build, picks a model from LM Studio and shows the QR code.
;
; Your settings, chat history, logs and downloaded llama.cpp live in
; %LOCALAPPDATA%\Relay and are kept on uninstall unless you choose otherwise.

#ifndef AppVersion
  #define AppVersion "1.0.18"
#endif
#ifndef SourceExe
  #define SourceExe "..\server\target\release\relay.exe"
#endif
#ifndef DesktopExe
  #define DesktopExe "..\desktop\src-tauri\target\release\relay-desktop.exe"
#endif

#define AppName "Relay"
#define FirewallRule "Relay (Tailscale only)"

[Setup]
AppId={{6C1F3B2E-4E5A-4C38-9B1E-2E7D9C5A1F40}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Relay
AppComments=Run local coding agents on this PC and control them from your phone over Tailscale.
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=Output
OutputBaseFilename=RelaySetup-{#AppVersion}
SetupIconFile=relay.ico
UninstallDisplayIcon={app}\relay.ico
UninstallDisplayName={#AppName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel2=This will install [name/ver] on your computer.%n%nRelay runs coding agents on this PC with your own GPU (llama.cpp) and lets you chat with them from the Relay phone app, anywhere, over Tailscale.%n%nEverything is set up automatically on first start.

[Tasks]
Name: "startup"; Description: "Start Relay when I sign in to Windows"; GroupDescription: "Options:"
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Options:"; Flags: unchecked

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#DesktopExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "relay.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\server\config.example.toml"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; DestName: "README.md"; Flags: ignoreversion
; The web UI bundle, served by the brain to browsers (the aarch64 PWA and
; any other machine that opens it in a browser).
Source: "..\mobile\dist\*"; DestDir: "{app}\web"; Flags: recursesubdirs ignoreversion
; Skills that ship with Relay (e.g. PCB design). Relay reads them from here
; next to the exe; they are replaced on every update.
Source: "..\server\skills\*"; DestDir: "{app}\skills"; Excludes: "__pycache__,*.pyc,build,fab"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; Drop skill files removed since the last version.
Type: filesandordirs; Name: "{app}\skills"

[Icons]
Name: "{group}\Relay"; Filename: "{app}\relay-desktop.exe"; WorkingDir: "{app}"; Comment: "Chat with your coding agents and manage projects"; AppUserModelID: "com.example.relay.desktop"
Name: "{group}\Relay data folder"; Filename: "{localappdata}\Relay"; Comment: "Settings, logs, models and chat history"
Name: "{group}\Uninstall Relay"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Relay"; Filename: "{app}\relay-desktop.exe"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{userstartup}\Relay"; Filename: "{app}\relay-desktop.exe"; Parameters: "--minimized"; WorkingDir: "{app}"; Tasks: startup

[Run]
; Allow inbound connections to Relay only from Tailscale's address range, for both
; the app (which runs the server in-process) and the command-line server. Deleting
; by name removes every rule with that name, including older single-program ones.
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""{#FirewallRule}"""; Flags: runhidden waituntilterminated; StatusMsg: "Configuring Windows Firewall..."
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""{#FirewallRule}"" dir=in action=allow protocol=TCP localport=8765 remoteip=100.64.0.0/10 program=""{app}\relay-desktop.exe"" profile=any enable=yes"; Flags: runhidden waituntilterminated; StatusMsg: "Configuring Windows Firewall..."
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""{#FirewallRule}"" dir=in action=allow protocol=TCP localport=8765 remoteip=100.64.0.0/10 program=""{app}\relay.exe"" profile=any enable=yes"; Flags: runhidden waituntilterminated; StatusMsg: "Configuring Windows Firewall..."
Filename: "https://go.microsoft.com/fwlink/p/?LinkId=2124703"; Description: "Get Microsoft Edge WebView2 (needed by the Relay app)"; Flags: postinstall shellexec skipifsilent runasoriginaluser; Check: not WebView2Installed
Filename: "https://tailscale.com/download/windows"; Description: "Get Tailscale (needed to reach Relay from your phone)"; Flags: postinstall shellexec skipifsilent runasoriginaluser; Check: not TailscaleInstalled
Filename: "{app}\relay-desktop.exe"; WorkingDir: "{app}"; Description: "Open Relay now"; Flags: postinstall nowait skipifsilent runasoriginaluser
; Updates started from the app run silently with /RELAUNCH=1: open Relay again afterwards.
Filename: "{app}\relay-desktop.exe"; WorkingDir: "{app}"; Flags: nowait runasoriginaluser; Check: ShouldRelaunch

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/IM relay-desktop.exe /T /F"; Flags: runhidden; RunOnceId: "StopRelayApp"
Filename: "{sys}\taskkill.exe"; Parameters: "/IM relay.exe /T /F"; Flags: runhidden; RunOnceId: "StopRelay"
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""{#FirewallRule}"""; Flags: runhidden; RunOnceId: "RemoveFirewallRule"

[Code]
function TailscaleInstalled: Boolean;
begin
  Result := FileExists(ExpandConstant('{commonpf64}\Tailscale\tailscale.exe'))
    or FileExists(ExpandConstant('{commonpf32}\Tailscale\tailscale.exe'))
    or RegKeyExists(HKLM, 'SOFTWARE\Tailscale IPN');
end;

{ The Relay app draws its window with WebView2, which ships with Windows 11 and current Windows 10. }
function WebView2Installed: Boolean;
var
  V: String;
begin
  Result := (RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', V) and (V <> '') and (V <> '0.0.0.0'))
    or (RegQueryStringValue(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', V) and (V <> '') and (V <> '0.0.0.0'));
end;

{ Stop a running Relay (and its llama-server) so the exe can be replaced. }
function ShouldRelaunch: Boolean;
begin
  Result := ExpandConstant('{param:relaunch|0}') = '1';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM relay-desktop.exe /T /F', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM relay.exe /T /F', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := '';
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  { Silent installs skip this; SuppressibleMsgBox also honours /SUPPRESSMSGBOXES. }
  if (CurPageID = wpReady) and not WizardSilent and not TailscaleInstalled then
    SuppressibleMsgBox('Tailscale was not found on this PC.' + #13#10#13#10 +
      'Relay only accepts connections over Tailscale, so install Tailscale on this PC and on your phone ' +
      'and sign in with the same account. You can do that after this setup finishes.',
      mbInformation, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{localappdata}\Relay');
    if DirExists(DataDir) and not UninstallSilent then
      if SuppressibleMsgBox('Also delete your Relay data?' + #13#10#13#10 + DataDir + #13#10#13#10 +
          'This holds your settings, chat history, logs, the downloaded llama.cpp and anything you put in its models folder. ' +
          'Your project folders are never touched.',
          mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES then
        DelTree(DataDir, True, True, True);
  end;
end;
