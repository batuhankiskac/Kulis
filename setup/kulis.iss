; setup/kulis.iss - Inno Setup script for Kulis-<version>-win-x64-setup.exe (built by the release workflow).
; Per-user install (no admin prompt) into %LOCALAPPDATA%\Programs\Kulis, a Start menu entry, an optional desktop
; icon and an uninstaller. Defines passed by the workflow: AppVersion, SrcDir (unpacked win-x64 folder), OutDir.
#define AppName "Kulis"

[Setup]
AppId={{6B7E1C2A-4D3F-4E8B-9A51-2C0F7D9E4B13}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=Kulis
DefaultDirName={localappdata}\Programs\Kulis
DefaultGroupName=Kulis
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutDir}
OutputBaseFilename=Kulis-{#AppVersion}-win-x64-setup
SetupIconFile={#SrcDir}\Kulis.ico
UninstallDisplayIcon={app}\Kulis.exe
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SrcDir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion; Excludes: "Kulis.ico,README.txt"

[InstallDelete]
; A previous version's app files are replaced whole, so removed source files do not linger.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"

[Icons]
Name: "{autoprograms}\Kulis"; Filename: "{app}\Kulis.exe"; AppUserModelID: "Kulis.Kulis"
Name: "{autodesktop}\Kulis"; Filename: "{app}\Kulis.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Kulis.exe"; Description: "{cm:LaunchProgram,Kulis}"; Flags: nowait postinstall skipifsilent
