$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$version = (Get-Content 'source/apps/desktop/src-tauri/tauri.conf.json' -Raw | ConvertFrom-Json).version
if ($version -ne '0.1.4') { throw "Unexpected release version $version" }
$sourceSha = (git -C source rev-parse HEAD).Trim()
$installers = @(Get-ChildItem 'source/target/release/bundle/nsis/' -Filter '*-setup.exe')
if ($installers.Count -ne 1) { throw "Expected one installer, found $($installers.Count)" }
$output = New-Item -ItemType Directory -Path 'release-output' -Force
$file = "oh-bilibili-$version-windows-x64-setup.exe"
$installer = Copy-Item $installers[0].FullName (Join-Path $output.FullName $file) -PassThru
$folder = Join-Path $env:RUNNER_TEMP 'oh-bilibili-installed'
& ./.github/release-check/install-previous.ps1 -InstallFolder $folder
$setup = Start-Process -FilePath $installer.FullName -ArgumentList "/S /D=$folder" -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "Installer exited with $($setup.ExitCode)" }
$programs = @(Get-ChildItem $folder -Filter '*.exe' | Where-Object Name -NotMatch '^(uninstall|unins|yt-dlp)')
if ($programs.Count -ne 1) { throw "Expected one installed app, found $($programs.Count)" }
$program = $programs[0]
$programVersion = ([version]$program.VersionInfo.ProductVersion).ToString(3)
if ($programVersion -ne $version) { throw "Installed product version $programVersion differs from $version" }
$exeHash = (Get-FileHash $program.FullName).Hash
$extracted = Join-Path $env:RUNNER_TEMP 'oh-bilibili-nsis-payload'
& 7z e -y "-o$extracted" $installer.FullName $program.Name
if ($exeHash -ne (Get-FileHash (Join-Path $extracted $program.Name)).Hash) { throw 'Installed application differs from the NSIS payload' }
$releaseBytes = [IO.File]::ReadAllBytes((Resolve-Path 'source/target/release/bilimusic.exe'))
$offset = [Text.Encoding]::Latin1.GetString($releaseBytes).IndexOf('__TAURI_BUNDLE_TYPE_VAR_UNK', [StringComparison]::Ordinal)
if ($offset -lt 0) { throw 'The release executable has no Tauri bundle marker' }
[Text.Encoding]::ASCII.GetBytes('__TAURI_BUNDLE_TYPE_VAR_NSS').CopyTo($releaseBytes, $offset)
$patchedHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($releaseBytes))
if ($exeHash -ne $patchedHash) { throw 'The NSIS payload differs from the release executable beyond its bundle marker' }
$header = [IO.File]::ReadAllBytes($program.FullName)
$peOffset = [BitConverter]::ToInt32($header, 0x3C)
$machine = [BitConverter]::ToUInt16($header, $peOffset + 4)
if ($machine -ne 0x8664) { throw "Unexpected PE architecture: $machine" }
$installedDownloader = Join-Path $folder 'yt-dlp.exe'
if ((Get-FileHash $installedDownloader).Hash -ne (Get-FileHash source/resources/yt-dlp.exe).Hash) { throw 'Bundled downloader differs from the verified input' }
$downloaderVersion = (& $installedDownloader --version).Trim()
$audioEndpoints = @(Get-PnpDevice -PresentOnly -Class AudioEndpoint -ErrorAction SilentlyContinue)
Write-Host "Present sound endpoints: $($audioEndpoints.Count)"
if ($audioEndpoints.Count -eq 0) {
  $env:VERIFY_NO_AUDIO = '1'
}
$env:RUST_BACKTRACE = '1'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-address=127.0.0.1 --remote-debugging-port=19864'
$stderr = Join-Path $env:RUNNER_TEMP 'oh-bilibili-stderr.log'
$process = Start-Process -FilePath $program.FullName -PassThru -RedirectStandardError $stderr
try {
  $window = $false
  for ($i = 0; $i -lt 90; $i++) {
    $process.Refresh()
    if ($process.HasExited) { throw "Application exited with $($process.ExitCode)" }
    if ($process.MainWindowHandle -ne 0 -and $process.MainWindowTitle -eq 'oh-bilibili') { $window = $true; break }
    Start-Sleep -Seconds 1
  }
  if (-not $window) { throw 'Installed executable did not create the main window' }
  node .github/release-check/upgrade.mjs verify
  if ($LASTEXITCODE -ne 0) { throw 'Upgraded profile failed verification' }
  node .github/release-check/window.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Installed window failed startup checks' }
  $hash = (Get-FileHash $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  [ordered]@{ source=$sourceSha; version=$version; architecture='x64'; sha256=$hash; exeSha256=$exeHash.ToLowerInvariant(); productVersion=$programVersion; pnpAudioEndpoints=$audioEndpoints.Count; noAudioCheck=($env:VERIFY_NO_AUDIO -eq '1'); ytDlp=$downloaderVersion; mainWindow=$process.MainWindowTitle; processPath=$program.Name } |
    ConvertTo-Json | Set-Content (Join-Path $output.FullName 'windows-verification.json') -Encoding utf8
  Write-Host "Installed and opened $file at $sourceSha, SHA256 $hash"
} finally {
  if (-not $process.HasExited) { $process.CloseMainWindow() | Out-Null }
  if (Test-Path $stderr) { Get-Content $stderr -Tail 24 }
}
