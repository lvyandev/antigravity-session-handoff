[CmdletBinding()]
param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetBase = if ($env:ANTIGRAVITY_PLUGINS_DIR) {
  $env:ANTIGRAVITY_PLUGINS_DIR
} else {
  Join-Path $env:USERPROFILE '.gemini\config\plugins'
}
$Dest = Join-Path $TargetBase 'session-handoff'
$DataDir = if ($env:SESSION_HANDOFF_DATA_DIR) {
  $env:SESSION_HANDOFF_DATA_DIR
} else {
  Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\session-handoff'
}

if ($Uninstall) {
  if (Test-Path -LiteralPath $Dest) {
    Remove-Item -LiteralPath $Dest -Recurse -Force
    Write-Host "Removed plugin directory: $Dest"
  } else {
    Write-Host "Plugin directory not found (already removed): $Dest"
  }
  Write-Host "User handoff config & archives are preserved at: $DataDir"
  exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js (>= 18) is required but was not found in PATH.'
}

$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 18) {
  $nodeVer = & node -v
  throw "Node.js >= 18 is required (found $nodeVer)."
}

New-Item -ItemType Directory -Force -Path $TargetBase | Out-Null
if (Test-Path -LiteralPath $Dest) {
  Remove-Item -LiteralPath $Dest -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $Dest | Out-Null

$items = @(
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'README.md',
  'assets',
  'lib',
  'scripts',
  'server',
  'skills'
)

foreach ($item in $items) {
  $src = Join-Path $RepoRoot $item
  if (-not (Test-Path -LiteralPath $src)) {
    throw "Missing required plugin file/directory: $src"
  }
  Copy-Item -LiteralPath $src -Destination $Dest -Recurse -Force
}

Write-Host "Installed session-handoff into: $Dest"
Write-Host ''
Write-Host 'Next step:'
Write-Host "  1. Open Antigravity -> Customizations / Plugins and enable 'Session Handoff'."
Write-Host "  2. If upgrading an existing installation, toggle 'Session Handoff' off and back on once to reload the MCP server."
