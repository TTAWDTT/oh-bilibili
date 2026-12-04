param([Parameter(Mandatory)][string]$InstallFolder)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$previous = Join-Path $env:RUNNER_TEMP 'oh-bilibili-0.1.4-windows-x64-setup.exe'
gh release download v0.1.4 --repo TTAWDTT/oh-bilibili --pattern 'oh-bilibili-0.1.4-windows-x64-setup.exe' --output $previous
if ((Get-FileHash $previous).Hash -ne '9221f22bccdda7b049a42db82d3c26e7f9a8ddbb1ad151fb1b56bbe45159cb55') {
  throw 'The v0.1.4 installer does not match its published checksum'
}
$setup = Start-Process -FilePath $previous -ArgumentList "/S /D=$InstallFolder" -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "Previous installer exited with $($setup.ExitCode)" }
$program = Get-ChildItem $InstallFolder -Filter '*.exe' | Where-Object Name -NotMatch '^(uninstall|unins|yt-dlp)'
if (([version]$program.VersionInfo.ProductVersion).ToString(3) -ne '0.1.4') { throw 'Expected installed 0.1.4' }
$music = [Environment]::GetFolderPath([Environment+SpecialFolder]::MyMusic, [Environment+SpecialFolderOption]::Create)
$downloads = New-Item -ItemType Directory -Path (Join-Path $music 'BiliMusic') -Force
$audio = Join-Path $downloads.FullName '升级前的分集 [BV1Upgrade01].m4a'
Copy-Item -LiteralPath 'source/crates/core/tests/fixtures/local-playback.m4a' -Destination $audio
$appData = Join-Path $env:APPDATA 'dev.bilimusic.app'
$db = Join-Path $appData 'library.sqlite'
python .github/release-check/seed-library.py $db $audio
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-address=127.0.0.1 --remote-debugging-port=19864'
$old = Start-Process -FilePath $program.FullName -PassThru
try {
  node .github/release-check/upgrade.mjs seed
  if ($LASTEXITCODE -ne 0) { throw 'Previous application did not save the test profile' }
} finally {
  $old.Refresh()
  if (!$old.HasExited) {
    $old.CloseMainWindow() | Out-Null
    if (!$old.WaitForExit(30000)) { throw 'Previous application did not exit before upgrade' }
  }
}
if ((Get-FileHash -LiteralPath $audio).Hash -ne (Get-FileHash 'source/crates/core/tests/fixtures/local-playback.m4a').Hash) {
  throw 'Audio fixture changed in the old installation'
}
