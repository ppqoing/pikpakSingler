[CmdletBinding()]
param(
  [ValidateSet('edge', 'chrome')][string]$Browser = 'edge',
  [string]$OutputRoot = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$distDirectory = if ([string]::IsNullOrWhiteSpace($OutputRoot)) {
  [IO.Path]::GetFullPath((Join-Path $projectRoot 'dist'))
} elseif ([IO.Path]::IsPathRooted($OutputRoot)) {
  [IO.Path]::GetFullPath($OutputRoot)
} else {
  [IO.Path]::GetFullPath((Join-Path $projectRoot $OutputRoot))
}
$stageName = if ($Browser -eq 'chrome') { 'chrome-stage' } else { 'stage' }
$zipName = if ($Browser -eq 'chrome') {
  'pikpak-deduplicator-chrome-1.0.0.zip'
} else {
  'pikpak-deduplicator-1.0.0.zip'
}
$stageDirectory = [IO.Path]::GetFullPath((Join-Path $distDirectory $stageName))
$zipPath = [IO.Path]::GetFullPath((Join-Path $distDirectory $zipName))

function Assert-PathInsideProject {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Label
  )

  $rootWithSeparator = $projectRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
  if (-not $Path.StartsWith($rootWithSeparator, [StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label is outside the project root: $Path"
  }
}

function Assert-NotReparsePoint {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Label
  )

  if (Test-Path -LiteralPath $Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Label must not be a reparse point: $Path"
    }
  }
}

Assert-PathInsideProject -Path $distDirectory -Label 'output directory'
Assert-PathInsideProject -Path $stageDirectory -Label "output/$stageName directory"
Assert-PathInsideProject -Path $zipPath -Label 'release ZIP'
Assert-NotReparsePoint -Path $distDirectory -Label 'output directory'
Assert-NotReparsePoint -Path $stageDirectory -Label "output/$stageName directory"

if ((Test-Path -LiteralPath $distDirectory) -and -not (Get-Item -LiteralPath $distDirectory).PSIsContainer) {
  throw "OutputRoot must be a directory: $distDirectory"
}
if (-not (Test-Path -LiteralPath $distDirectory)) {
  New-Item -ItemType Directory -Path $distDirectory -Force | Out-Null
}
if (Test-Path -LiteralPath $stageDirectory) {
  Remove-Item -LiteralPath $stageDirectory -Recurse -Force
}
New-Item -ItemType Directory -Path $stageDirectory -Force | Out-Null

$runtimeItems = @(
  'manifest.json',
  'auth',
  'content',
  'api',
  'lib',
  'core',
  'storage',
  'tasks',
  'background',
  'dashboard'
  'diagnostics'
)

foreach ($relativePath in $runtimeItems) {
  $source = [IO.Path]::GetFullPath((Join-Path $projectRoot $relativePath))
  Assert-PathInsideProject -Path $source -Label "runtime source $relativePath"
  if (-not (Test-Path -LiteralPath $source)) {
    throw "Missing runtime item: $relativePath"
  }
  Assert-NotReparsePoint -Path $source -Label "runtime source $relativePath"
  Copy-Item -LiteralPath $source -Destination $stageDirectory -Recurse -Force
}

if (Test-Path -LiteralPath $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}
Compress-Archive -Path (Join-Path $stageDirectory '*') -DestinationPath $zipPath -CompressionLevel Optimal

Write-Host "Release package created: $zipPath"
