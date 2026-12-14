# Cuebook CLI (cbk) + Official Skills Windows PowerShell installer
# Usage: irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
# Pin version: $env:CUEBOOK_CLI_VERSION = "v0.3.0"; irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
# Skip skills: $env:CUEBOOK_SKIP_SKILLS = "1"; irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex

$ErrorActionPreference = "Stop"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on platforms where SecurityProtocol is managed by the OS
}

$SKIP_SKILLS = $false
if ($env:CUEBOOK_SKIP_SKILLS -match '^(1|true|yes)$') {
    $SKIP_SKILLS = $true
}
foreach ($arg in $args) {
    if ($arg -eq "-NoSkills" -or $arg -eq "--no-skills") {
        $SKIP_SKILLS = $true
    } elseif ($arg -eq "-h" -or $arg -eq "--help" -or $arg -eq "-Help") {
        Write-Host @"
Usage: install.ps1 [--no-skills | -NoSkills]

Options:
  --no-skills, -NoSkills   Install Cuebook CLI (cbk) only and skip official Cuebook Skills.
  -h, --help               Show this help message.

Environment variables:
  CUEBOOK_CLI_VERSION        Release version tag to install (default: latest, e.g. v0.3.0).
  CUEBOOK_CLI_RELEASE_REPO   GitHub owner/repo for CLI releases (default: cuebook-public/cuebook-cli).
  CUEBOOK_CLI_DOWNLOAD_BASE  Explicit base URL override for cbk.mjs and cbk.mjs.sha256.
  CUEBOOK_SKIP_SKILLS=1      Same as --no-skills.
  CUEBOOK_INSTALL_DIR        Target directory for cbk.cmd/cuebook.cmd (default: ~\.local\bin).
  CUEBOOK_SHARE_DIR          Target directory for cbk.mjs bundle (default: ~\.local\share\cuebook).
  CUEBOOK_SKILLS_DIR         Target directory for official skills (default: ~\.agents\skills).
"@
        return
    } else {
        throw "cbk-install error: Unknown option: $arg (use --help for usage)"
    }
}

$USER_HOME = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$BIN_DIR = if ($env:CUEBOOK_INSTALL_DIR) { $env:CUEBOOK_INSTALL_DIR } else { Join-Path $USER_HOME ".local\bin" }
$SHARE_DIR = if ($env:CUEBOOK_SHARE_DIR) { $env:CUEBOOK_SHARE_DIR } else { Join-Path $USER_HOME ".local\share\cuebook" }
$AGENTS_SKILLS_DIR = if ($env:CUEBOOK_SKILLS_DIR) { $env:CUEBOOK_SKILLS_DIR } else { Join-Path $USER_HOME ".agents\skills" }
$CLAUDE_DIR = Join-Path $USER_HOME ".claude"
$CLAUDE_SKILLS_DIR = Join-Path $CLAUDE_DIR "skills"

$SERVER_ORIGIN = if ($env:CUEBOOK_SERVER_URL) {
    $env:CUEBOOK_SERVER_URL.TrimEnd('/')
} else {
    "https://cuebook.app"
}
$CLI_RELEASE_REPO = if ($env:CUEBOOK_CLI_RELEASE_REPO) {
    $env:CUEBOOK_CLI_RELEASE_REPO
} else {
    "cuebook-public/cuebook-cli"
}
$CLI_VERSION = if ($env:CUEBOOK_CLI_VERSION) {
    $env:CUEBOOK_CLI_VERSION
} else {
    "latest"
}

$BUNDLE_SOURCE = $env:CUEBOOK_BUNDLE_PATH
$SHA256_SOURCE = $env:CUEBOOK_SHA256_PATH
$EXPECTED_SHA256 = $env:CUEBOOK_EXPECTED_SHA256
$SKILLS_ZIP_URL = if ($env:CUEBOOK_SKILLS_ZIP_URL) {
    $env:CUEBOOK_SKILLS_ZIP_URL
} else {
    "https://github.com/cuebook-public/cuebook-skills/archive/refs/heads/main.zip"
}
$SKILLS_ZIP_PATH = $env:CUEBOOK_SKILLS_ZIP_PATH
$OFFICIAL_SKILLS = @("query-cuebook", "variant-hunter", "chain-dispersion", "morning-desk-brief", "portfolio-watch")

function Fail-Install {
    param([string]$Message)
    throw "cbk-install error: $Message"
}

function Warn-Install {
    param([string]$Message)
    Write-Warning "cbk-install warning: $Message"
}

if ($CLI_RELEASE_REPO -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' -or $CLI_RELEASE_REPO -match '(^|/)\.\.?(/|$)') {
    Fail-Install "Invalid CUEBOOK_CLI_RELEASE_REPO '$CLI_RELEASE_REPO' (expected owner/repo with [A-Za-z0-9._-])."
}

if (-not $CLI_VERSION -or $CLI_VERSION -eq "latest") {
    $DEFAULT_DOWNLOAD_BASE = "https://github.com/$CLI_RELEASE_REPO/releases/latest/download"
} else {
    if ($CLI_VERSION -notmatch '^[A-Za-z0-9._-]+$' -or $CLI_VERSION -eq "." -or $CLI_VERSION -eq "..") {
        Fail-Install "Invalid CUEBOOK_CLI_VERSION '$CLI_VERSION' (only [A-Za-z0-9._-] allowed)."
    }
    $TAG = if ($CLI_VERSION.StartsWith("v")) { $CLI_VERSION } else { "v$CLI_VERSION" }
    $DEFAULT_DOWNLOAD_BASE = "https://github.com/$CLI_RELEASE_REPO/releases/download/$TAG"
}

if ($env:CUEBOOK_CLI_DOWNLOAD_BASE) {
    $DOWNLOAD_BASE = $env:CUEBOOK_CLI_DOWNLOAD_BASE.TrimEnd('/')
    $parsedDownloadUri = $null
    if ($DOWNLOAD_BASE -match '^https?://[^/]*@' -or (([System.Uri]::TryCreate($DOWNLOAD_BASE, [System.UriKind]::Absolute, [ref]$parsedDownloadUri)) -and $parsedDownloadUri.UserInfo)) {
        Fail-Install "Invalid CUEBOOK_CLI_DOWNLOAD_BASE (embedded credentials are not allowed)."
    }
    if ($DOWNLOAD_BASE -match '\s' -or $DOWNLOAD_BASE -notmatch '^(https://[^/]+(/.*)?|http://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(/.*)?)$') {
        Fail-Install "Invalid CUEBOOK_CLI_DOWNLOAD_BASE '$($env:CUEBOOK_CLI_DOWNLOAD_BASE)' (must use https://, http://127.0.0.1, or http://localhost)."
    }
} else {
    if ($env:CUEBOOK_INSTALL_ORIGIN) {
        Warn-Install "CUEBOOK_INSTALL_ORIGIN is deprecated and ignored; use CUEBOOK_CLI_DOWNLOAD_BASE instead."
    }
    $DOWNLOAD_BASE = $DEFAULT_DOWNLOAD_BASE
}

function Invoke-DownloadFile {
    param(
        [string]$Uri,
        [string]$OutFile,
        [int]$TimeoutSec = 60
    )
    $iwrParams = @{
        Uri        = $Uri
        OutFile    = $OutFile
        TimeoutSec = $TimeoutSec
    }
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        $iwrParams["UseBasicParsing"] = $true
    }
    Invoke-WebRequest @iwrParams
}

function Get-NodeMajorVersion {
    param([string]$NodeExe)
    if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
        return $null
    }
    try {
        $ver = & $NodeExe -p 'process.versions.node.split(".")[0]' 2>$null
        if ($ver -match '^\d+$') {
            return [int]$ver
        }
    } catch {
        return $null
    }
    return $null
}

function Find-Node20 {
    $candidates = New-Object System.Collections.Generic.List[string]

    if ($env:CUEBOOK_NODE_BIN) {
        $candidates.Add($env:CUEBOOK_NODE_BIN)
    }

    $cmdNode = Get-Command node -ErrorAction SilentlyContinue
    if ($cmdNode -and $cmdNode.Source) {
        $candidates.Add($cmdNode.Source)
    }

    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe"))
    }
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"))
    }
    if ($USER_HOME) {
        $candidates.Add((Join-Path $USER_HOME ".volta\bin\node.exe"))
    }
    if ($env:NVM_SYMLINK) {
        $candidates.Add((Join-Path $env:NVM_SYMLINK "node.exe"))
    }

    foreach ($cand in $candidates) {
        $maj = Get-NodeMajorVersion -NodeExe $cand
        if ($null -ne $maj -and $maj -ge 20) {
            return $cand
        }
    }
    return $null
}

$PINNED_NODE = Find-Node20
if (-not $PINNED_NODE) {
    Fail-Install "Node.js >= 20 is required. Install Node 20+ (e.g., 'winget install OpenJS.NodeJS.LTS' or https://nodejs.org) and retry."
}

New-Item -ItemType Directory -Path $SHARE_DIR -Force | Out-Null
New-Item -ItemType Directory -Path $BIN_DIR -Force | Out-Null

$PID_STR = [string]$PID
$TMP_BUNDLE = Join-Path $SHARE_DIR ".cbk.mjs.tmp.$PID_STR"
$TMP_SHA = Join-Path $SHARE_DIR ".cbk.sha256.tmp.$PID_STR"
$TMP_SKILLS_ZIP = Join-Path $SHARE_DIR ".cbk-skills.tmp.$PID_STR.zip"
$TMP_SKILLS_DIR = Join-Path $SHARE_DIR ".cbk-skills.extract.tmp.$PID_STR"

function Cleanup-TempFiles {
    foreach ($p in @($TMP_BUNDLE, $TMP_SHA, $TMP_SKILLS_ZIP)) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
        }
    }
    if ($TMP_SKILLS_DIR -and (Test-Path -LiteralPath $TMP_SKILLS_DIR)) {
        Remove-Item -LiteralPath $TMP_SKILLS_DIR -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-ZipArchiveSafe {
    param(
        [string]$ZipPath,
        [string]$DestRoot
    )
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $fullRoot = [System.IO.Path]::GetFullPath($DestRoot)
    if (-not $fullRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
        $fullRoot = $fullRoot + [System.IO.Path]::DirectorySeparatorChar
    }
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        if ($archive.Entries.Count -eq 0) {
            return $false
        }
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            if (-not $name) {
                return $false
            }
            if ($name.StartsWith("/") -or $name.StartsWith("\") -or $name.Contains(":")) {
                return $false
            }
            $segments = $name -split '[/\\]'
            foreach ($seg in $segments) {
                if ($seg -eq "..") {
                    return $false
                }
            }
            $combined = [System.IO.Path]::GetFullPath((Join-Path $DestRoot $name))
            if (-not $combined.StartsWith($fullRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
                return $false
            }
        }
        return $true
    } finally {
        $archive.Dispose()
    }
}

function Copy-SkillDirAtomic {
    param(
        [string]$SrcDir,
        [string]$DestParent,
        [string]$SkillName
    )
    $destDir = Join-Path $DestParent $SkillName
    $stageDir = Join-Path $DestParent ".$SkillName.tmp.$PID_STR"
    $backupDir = Join-Path $DestParent ".$SkillName.old.$PID_STR"

    if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
    if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force }

    Copy-Item -LiteralPath $SrcDir -Destination $stageDir -Recurse -Force

    if (Test-Path -LiteralPath $destDir) {
        Move-Item -LiteralPath $destDir -Destination $backupDir -Force
    }

    try {
        Move-Item -LiteralPath $stageDir -Destination $destDir -Force
        if (Test-Path -LiteralPath $backupDir) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {
        if (Test-Path -LiteralPath $stageDir) {
            Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ((Test-Path -LiteralPath $backupDir) -and -not (Test-Path -LiteralPath $destDir)) {
            Move-Item -LiteralPath $backupDir -Destination $destDir -Force -ErrorAction SilentlyContinue
        }
        throw
    }
}

function Resolve-PhysicalPath {
    param([string]$TargetPath)
    $current = [System.IO.Path]::GetFullPath($TargetPath).TrimEnd('\', '/')
    for ($depth = 0; $depth -lt 10; $depth++) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if (-not $item) { break }
        $linkTarget = $null
        if ($item.PSObject.Properties['Target'] -and $item.Target) {
            $linkTarget = if ($item.Target -is [Array]) { $item.Target[0] } else { [string]$item.Target }
        }
        if (-not $linkTarget) { break }
        if ([System.IO.Path]::IsPathRooted($linkTarget)) {
            $current = [System.IO.Path]::GetFullPath($linkTarget).TrimEnd('\', '/')
        } else {
            $parentDir = Split-Path -Parent $current
            $current = [System.IO.Path]::GetFullPath((Join-Path $parentDir $linkTarget)).TrimEnd('\', '/')
        }
    }
    return $current
}

function Ensure-UserPathContains {
    param([string]$DirToAdd)
    $normalizedTarget = $DirToAdd.TrimEnd('\')
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @()
    if ($currentUserPath) {
        $entries = @($currentUserPath -split ';' | Where-Object { $_ -and $_.Trim().Length -gt 0 })
    }

    $alreadyInUserPath = $false
    foreach ($entry in $entries) {
        if ($entry.Trim().TrimEnd('\').Equals($normalizedTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
            $alreadyInUserPath = $true
            break
        }
    }

    if (-not $alreadyInUserPath) {
        $newUserPath = if ($entries.Count -gt 0) {
            (@($entries) + @($DirToAdd)) -join ';'
        } else {
            $DirToAdd
        }
        [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    }

    $sessionEntries = @()
    if ($env:Path) {
        $sessionEntries = @($env:Path -split ';' | Where-Object { $_ -and $_.Trim().Length -gt 0 })
    }
    $alreadyInSession = $false
    foreach ($entry in $sessionEntries) {
        if ($entry.Trim().TrimEnd('\').Equals($normalizedTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
            $alreadyInSession = $true
            break
        }
    }
    if (-not $alreadyInSession) {
        $env:Path = if ($env:Path) { "$DirToAdd;$env:Path" } else { $DirToAdd }
    }

    return (-not $alreadyInUserPath)
}

try {
    if ($BUNDLE_SOURCE) {
        if (-not (Test-Path -LiteralPath $BUNDLE_SOURCE -PathType Leaf)) {
            Fail-Install "Bundle file not found: $BUNDLE_SOURCE"
        }
        Copy-Item -LiteralPath $BUNDLE_SOURCE -Destination $TMP_BUNDLE -Force
        if (-not $EXPECTED_SHA256) {
            if ($SHA256_SOURCE -and (Test-Path -LiteralPath $SHA256_SOURCE -PathType Leaf)) {
                $EXPECTED_SHA256 = ((Get-Content -LiteralPath $SHA256_SOURCE -TotalCount 1) -split '\s+')[0]
            } elseif (Test-Path -LiteralPath "$BUNDLE_SOURCE.sha256" -PathType Leaf) {
                $EXPECTED_SHA256 = ((Get-Content -LiteralPath "$BUNDLE_SOURCE.sha256" -TotalCount 1) -split '\s+')[0]
            }
        }
    } else {
        $BUNDLE_URL = "$DOWNLOAD_BASE/cbk.mjs"
        $SHA_URL = "$DOWNLOAD_BASE/cbk.mjs.sha256"
        Invoke-DownloadFile -Uri $BUNDLE_URL -OutFile $TMP_BUNDLE
        if (-not $EXPECTED_SHA256) {
            Invoke-DownloadFile -Uri $SHA_URL -OutFile $TMP_SHA
            $EXPECTED_SHA256 = ((Get-Content -LiteralPath $TMP_SHA -TotalCount 1) -split '\s+')[0]
            if (-not $EXPECTED_SHA256) {
                Fail-Install "Failed to read SHA-256 digest from $SHA_URL."
            }
        }
    }

    $bundleInfo = Get-Item -LiteralPath $TMP_BUNDLE -ErrorAction SilentlyContinue
    if (-not $bundleInfo -or $bundleInfo.Length -le 0) {
        Fail-Install "Downloaded cbk.mjs bundle is empty."
    }

    $firstLine = (Get-Content -LiteralPath $TMP_BUNDLE -TotalCount 1).TrimEnd("`r")
    if ($firstLine -ne "#!/usr/bin/env node") {
        Fail-Install "Invalid cbk.mjs header magic (expected '#!/usr/bin/env node')."
    }

    if ($EXPECTED_SHA256) {
        $normExpected = $EXPECTED_SHA256.Trim().ToLowerInvariant()
        if ($normExpected -notmatch '^[0-9a-f]{64}$') {
            Fail-Install "Malformed expected SHA-256 digest."
        }
        $actualSha = (Get-FileHash -LiteralPath $TMP_BUNDLE -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $normExpected) {
            Fail-Install "SHA-256 checksum mismatch for cbk.mjs (expected $normExpected, got $actualSha)."
        }
    }

    $TARGET_BUNDLE = Join-Path $SHARE_DIR "cbk.mjs"
    Move-Item -LiteralPath $TMP_BUNDLE -Destination $TARGET_BUNDLE -Force

    $wrapperLines = @(
        "@echo off"
        "setlocal"
        "set `"PINNED_NODE=$PINNED_NODE`""
        "set `"CBK_PATH=$TARGET_BUNDLE`""
        "if exist `"%PINNED_NODE%`" goto :run_pinned"
        "where node >nul 2>nul"
        "if not errorlevel 1 goto :run_path_node"
        "goto :no_node"
        ":run_pinned"
        "`"%PINNED_NODE%`" `"%CBK_PATH%`" %*"
        "exit /b %ERRORLEVEL%"
        ":run_path_node"
        "node `"%CBK_PATH%`" %*"
        "exit /b %ERRORLEVEL%"
        ":no_node"
        "echo cbk error: Node.js ^>= 20 is required but could not be found. 1>&2"
        "exit /b 1"
    )
    $wrapperContent = ($wrapperLines -join "`r`n") + "`r`n"

    $TARGET_CBK_CMD = Join-Path $BIN_DIR "cbk.cmd"
    $TARGET_CUEBOOK_CMD = Join-Path $BIN_DIR "cuebook.cmd"
    [System.IO.File]::WriteAllText($TARGET_CBK_CMD, $wrapperContent, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($TARGET_CUEBOOK_CMD, $wrapperContent, [System.Text.UTF8Encoding]::new($false))

    $PATH_UPDATED = $false
    try {
        $PATH_UPDATED = Ensure-UserPathContains -DirToAdd $BIN_DIR
    } catch {
        Warn-Install "Could not automatically update User PATH: $($_.Exception.Message)"
    }

    $INSTALLED_VERSION = (& $PINNED_NODE $TARGET_BUNDLE --version).Trim()

    $SKILLS_STATUS = "skipped"
    $CLAUDE_SYNCED = $false

    if (-not $SKIP_SKILLS) {
        try {
            if ($SKILLS_ZIP_PATH) {
                if (-not (Test-Path -LiteralPath $SKILLS_ZIP_PATH -PathType Leaf)) {
                    throw "Skills archive not found: $SKILLS_ZIP_PATH"
                }
                Copy-Item -LiteralPath $SKILLS_ZIP_PATH -Destination $TMP_SKILLS_ZIP -Force
            } else {
                Invoke-DownloadFile -Uri $SKILLS_ZIP_URL -OutFile $TMP_SKILLS_ZIP -TimeoutSec 60
            }

            $zipInfo = Get-Item -LiteralPath $TMP_SKILLS_ZIP -ErrorAction SilentlyContinue
            if (-not $zipInfo -or $zipInfo.Length -le 0) {
                throw "Downloaded Cuebook Skills archive is empty."
            }

            if (Test-Path -LiteralPath $TMP_SKILLS_DIR) {
                Remove-Item -LiteralPath $TMP_SKILLS_DIR -Recurse -Force
            }
            New-Item -ItemType Directory -Path $TMP_SKILLS_DIR -Force | Out-Null

            if (-not (Test-ZipArchiveSafe -ZipPath $TMP_SKILLS_ZIP -DestRoot $TMP_SKILLS_DIR)) {
                throw "Rejected Cuebook Skills archive due to unsafe path traversal entries."
            }

            Expand-Archive -LiteralPath $TMP_SKILLS_ZIP -DestinationPath $TMP_SKILLS_DIR -Force

            $skillsSrcRoot = $null
            if (Test-Path -LiteralPath (Join-Path $TMP_SKILLS_DIR "skills\query-cuebook\SKILL.md") -PathType Leaf) {
                $skillsSrcRoot = Join-Path $TMP_SKILLS_DIR "skills"
            } else {
                foreach ($topDir in (Get-ChildItem -LiteralPath $TMP_SKILLS_DIR -Directory)) {
                    $candidate = Join-Path $topDir.FullName "skills"
                    if (Test-Path -LiteralPath (Join-Path $candidate "query-cuebook\SKILL.md") -PathType Leaf) {
                        $skillsSrcRoot = $candidate
                        break
                    }
                }
            }

            if (-not $skillsSrcRoot) {
                throw "Could not locate official skills directory inside Cuebook Skills archive."
            }

            foreach ($skill in $OFFICIAL_SKILLS) {
                $skillMd = Join-Path (Join-Path $skillsSrcRoot $skill) "SKILL.md"
                if (-not (Test-Path -LiteralPath $skillMd -PathType Leaf)) {
                    throw "Expected skill '$skill' is missing from archive."
                }
            }

            New-Item -ItemType Directory -Path $AGENTS_SKILLS_DIR -Force | Out-Null
            foreach ($skill in $OFFICIAL_SKILLS) {
                Copy-SkillDirAtomic -SrcDir (Join-Path $skillsSrcRoot $skill) -DestParent $AGENTS_SKILLS_DIR -SkillName $skill
            }

            if ((Test-Path -LiteralPath $CLAUDE_SKILLS_DIR -PathType Container) -or (Test-Path -LiteralPath $CLAUDE_DIR -PathType Container)) {
                try {
                    New-Item -ItemType Directory -Path $CLAUDE_SKILLS_DIR -Force | Out-Null
                    $agentsRealPath = Resolve-PhysicalPath -TargetPath $AGENTS_SKILLS_DIR
                    $claudeRealPath = Resolve-PhysicalPath -TargetPath $CLAUDE_SKILLS_DIR
                    if (-not $agentsRealPath.Equals($claudeRealPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                        foreach ($skill in $OFFICIAL_SKILLS) {
                            Copy-SkillDirAtomic -SrcDir (Join-Path $AGENTS_SKILLS_DIR $skill) -DestParent $CLAUDE_SKILLS_DIR -SkillName $skill
                        }
                        $CLAUDE_SYNCED = $true
                    }
                } catch {
                    Warn-Install "Could not sync official skills into ${CLAUDE_SKILLS_DIR}: $($_.Exception.Message)"
                }
            }

            $SKILLS_STATUS = "installed"
        } catch {
            $SKILLS_STATUS = "failed"
            Warn-Install "Cuebook CLI installed successfully, but official Skills could not be installed: $($_.Exception.Message)"
            Write-Host "Manual Skills install:"
            Write-Host "  git clone https://github.com/cuebook-public/cuebook-skills.git"
            Write-Host "  Copy the 5 directories under cuebook-skills\skills\ into $AGENTS_SKILLS_DIR"
        }
    }

    Write-Host "Installed Cuebook CLI v$INSTALLED_VERSION to $TARGET_CBK_CMD (alias: $TARGET_CUEBOOK_CMD)"
    if ($SKILLS_STATUS -eq "installed") {
        Write-Host ("Installed official Cuebook Skills ({0}) to {1}" -f ($OFFICIAL_SKILLS -join ", "), $AGENTS_SKILLS_DIR)
        if ($CLAUDE_SYNCED) {
            Write-Host "Synced official Cuebook Skills into $CLAUDE_SKILLS_DIR"
        }
    } elseif ($SKILLS_STATUS -eq "skipped") {
        Write-Host "Skipped official Cuebook Skills installation (--no-skills / CUEBOOK_SKIP_SKILLS=1)"
    }
    if ($PATH_UPDATED) {
        Write-Host "Added $BIN_DIR to your User PATH (active in this session; open a new terminal for other sessions)."
    }
    Write-Host "Next steps:"
    Write-Host "  cbk auth login   # connect your Cuebook account ($SERVER_ORIGIN)"
    Write-Host "  cbk doctor       # verify CLI, auth, and connectivity"
} finally {
    Cleanup-TempFiles
}
