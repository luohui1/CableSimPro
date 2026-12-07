param(
    [string]$AppRoot = "",
    [string]$DesktopDir = "",
    [string]$StartMenuDir = "",
    [switch]$SkipDesktop,
    [switch]$SkipStartMenu,
    [switch]$Remove,
    [switch]$Json
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if ([string]::IsNullOrWhiteSpace($AppRoot)) {
    $resolvedRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
} else {
    $resolvedRoot = (Resolve-Path -LiteralPath $AppRoot).Path
}

if ([string]::IsNullOrWhiteSpace($DesktopDir)) {
    $DesktopDir = [Environment]::GetFolderPath("Desktop")
}
if ([string]::IsNullOrWhiteSpace($StartMenuDir)) {
    $StartMenuDir = [Environment]::GetFolderPath("Programs")
}

$desktopShortcut = if (-not [string]::IsNullOrWhiteSpace($DesktopDir)) {
    Join-Path $DesktopDir "CableSimPro.lnk"
} else {
    ""
}
$startMenuFolder = if (-not [string]::IsNullOrWhiteSpace($StartMenuDir)) {
    Join-Path $StartMenuDir "CableSimPro"
} else {
    ""
}
$startMenuShortcut = if (-not [string]::IsNullOrWhiteSpace($startMenuFolder)) {
    Join-Path $startMenuFolder "CableSimPro.lnk"
} else {
    ""
}

if ($Remove) {
    $removed = @()
    if ($desktopShortcut -and (Test-Path -LiteralPath $desktopShortcut)) {
        Remove-Item -LiteralPath $desktopShortcut -Force
        $removed += $desktopShortcut
    }
    if ($startMenuShortcut -and (Test-Path -LiteralPath $startMenuShortcut)) {
        Remove-Item -LiteralPath $startMenuShortcut -Force
        $removed += $startMenuShortcut
    }
    if ($startMenuFolder -and (Test-Path -LiteralPath $startMenuFolder)) {
        $remaining = @(Get-ChildItem -LiteralPath $startMenuFolder -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) {
            Remove-Item -LiteralPath $startMenuFolder -Force
        }
    }
    $report = [ordered]@{
        action = "removed"
        removed = $removed
    }
    if ($Json) {
        $report | ConvertTo-Json -Depth 4
    } else {
        Write-Output ("Removed shortcuts: " + ($removed -join ", "))
    }
    exit 0
}

$pythonwCandidates = @(
    (Join-Path $resolvedRoot "runtime\python\pythonw.exe"),
    (Join-Path $resolvedRoot ".venv\Scripts\pythonw.exe")
)
$pythonw = $pythonwCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $pythonw) {
    throw "Bundled pythonw.exe not found under '$resolvedRoot'. Extract the complete Windows release package first."
}

$launcher = Join-Path $resolvedRoot "scripts\desktop_launcher.py"
if (-not (Test-Path -LiteralPath $launcher)) {
    throw "Desktop launcher script not found: $launcher"
}

$icon = Join-Path $resolvedRoot "design\brand\app.ico"
if (-not (Test-Path -LiteralPath $icon)) {
    throw "Application icon not found: $icon"
}

# Build Chinese description via code points so Windows PowerShell 5.1 works without UTF-8 BOM.
$subtitle = -join ([int[]]@(0x7535, 0x7F06, 0x578B, 0x53F7, 0x4E0E, 0x8F7D, 0x6D41, 0x91CF, 0x5DE5, 0x4F5C, 0x53F0) | ForEach-Object { [char]$_ })
$description = "CableSimPro - $subtitle"
$arguments = "-I -B `"$launcher`""

$wsh = New-Object -ComObject WScript.Shell

function New-CableSimShortcut {
    param([string]$ShortcutPath)
    $parent = Split-Path -Parent $ShortcutPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $shortcut = $wsh.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $pythonw
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $resolvedRoot
    $shortcut.IconLocation = "$icon,0"
    $shortcut.Description = $description
    $shortcut.WindowStyle = 1
    $shortcut.Save()
}

$created = [ordered]@{}
if (-not $SkipDesktop -and $desktopShortcut) {
    New-CableSimShortcut -ShortcutPath $desktopShortcut
    $created["desktop_shortcut"] = $desktopShortcut
}
if (-not $SkipStartMenu -and $startMenuShortcut) {
    New-CableSimShortcut -ShortcutPath $startMenuShortcut
    $created["start_menu_shortcut"] = $startMenuShortcut
}

$result = [ordered]@{
    action = "installed"
    app_root = $resolvedRoot
    target = $pythonw
    arguments = $arguments
    working_directory = $resolvedRoot
    icon = "$icon,0"
    shortcuts = $created
}

if ($Json) {
    $result | ConvertTo-Json -Depth 4
} else {
    foreach ($entry in $created.GetEnumerator()) {
        Write-Output ("Created " + $entry.Key + ": " + $entry.Value)
    }
}
