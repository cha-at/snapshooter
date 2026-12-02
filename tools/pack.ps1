param(
  [string]$OutputDirectory = 'dist'
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $root 'manifest.json'
if (-not (Test-Path $manifestPath)) {
  throw "manifest.json not found at $manifestPath"
}
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
$version = $manifest.version

$outDir = Join-Path $root $OutputDirectory
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$zip = Join-Path $outDir "snapshooter-$version.zip"
if (Test-Path $zip) {
  Remove-Item $zip -Force
}

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('snapshooter-pack-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null

try {
  foreach ($item in @('manifest.json', 'background', 'icons', 'inject', 'lib', 'sidepanel')) {
    $source = Join-Path $root $item
    if (-not (Test-Path $source)) {
      throw "Missing required extension file: $source"
    }
    Copy-Item -Path $source -Destination $stage -Recurse -Force
  }

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  # Build the archive manually so entry names always use '/', which ZIP and
  # the Chrome Web Store expect (Compress-Archive on Windows PowerShell 5.1
  # writes backslashes).
  $archive = [System.IO.Compression.ZipFile]::Open(
    $zip,
    [System.IO.Compression.ZipArchiveMode]::Create
  )
  try {
    foreach ($file in Get-ChildItem -Path $stage -Recurse -File) {
      $relative = $file.FullName.Substring($stage.Length + 1).Replace('\', '/')
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $archive,
        $file.FullName,
        $relative,
        [System.IO.Compression.CompressionLevel]::Optimal
      ) | Out-Null
    }
  }
  finally {
    $archive.Dispose()
  }

  $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
  try {
    $names = @($archive.Entries | ForEach-Object { $_.FullName })
    if ($names -notcontains 'manifest.json') {
      throw 'ZIP is missing manifest.json at the root.'
    }
    $excluded = $names | Where-Object {
      $_ -like 'test/*' -or $_ -like 'docs/*' -or $_ -like 'tools/*' -or
      $_ -eq 'CHROMEWEBSTORE.md' -or $_ -eq 'README.md' -or $_ -eq 'PRIVACY.md'
    }
    if ($excluded) {
      throw "ZIP contains excluded files: $($excluded -join ', ')"
    }
    $size = [math]::Round((Get-Item $zip).Length / 1KB, 1)
    Write-Host "Packed $($names.Count) entries -> $zip ($size KB)"
  }
  finally {
    $archive.Dispose()
  }
}
finally {
  if (Test-Path $stage) {
    Remove-Item $stage -Recurse -Force
  }
}
