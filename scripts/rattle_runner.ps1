<#
.SYNOPSIS
    Isolated Linux Docker runner wrapper for Rattle & AnTT (Phase 2).

.DESCRIPTION
    Provides status diagnostics (--status) and strict container-isolated execution
    for trusted local workspaces against the optional Phase 3 `modelfusion-rattle:latest`
    Linux x86-64 image without touching Windows Registry or global PATH.

    SECURITY WARNING: Rattle is an unmaintained, unaudited research preview.
    NEVER run Rattle on untrusted third-party or bug-bounty target code.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\rattle_runner.ps1 --status
    powershell -ExecutionPolicy Bypass -File .\scripts\rattle_runner.ps1 --workspace C:\trusted\rattle-proj -- antt check src
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ImageName = "modelfusion-rattle:latest"
$PinnedCommit = "3237c1496bb7566637d2bacf51c67d8c984d4e56"

function Show-Usage {
    @"
ModelFusion Rattle / AnTT Isolated Linux Runner (Phase 2)

Usage:
  rattle_runner.ps1 --status
  rattle_runner.ps1 --workspace <TRUSTED_DIR> [-- <command...>]
  rattle_runner.ps1 --help

Options:
  --status              Check Docker status, '$ImageName' image presence,
                        available runtime RAM, free disk space, and vendored skills.
  --workspace <path>    Trusted local directory to mount read-only at /workspace:ro.
  --help, -h            Show this help text.

Security & Isolation:
  - Enforces: --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges:true
  - Workspace is mounted read-only (:ro); scratch output goes to a temp folder cleaned on exit.
  - NEVER mount untrusted third-party or bug-bounty code.
"@ | Write-Output
}

function Invoke-NativeQuiet {
    param(
        [string]$FileName,
        [string[]]$Arguments
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FileName
    $psi.Arguments = ($Arguments | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }) -join ' '
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    return [pscustomobject]@{
        ExitCode = $proc.ExitCode
        StdOut   = $stdout.Trim()
        StdErr   = $stderr.Trim()
    }
}

function Get-HostResources {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem
    $freeRamGb = [math]::Round(($os.FreePhysicalMemory * 1024) / 1GB, 2)
    $totalRamGb = [math]::Round(($os.TotalVisibleMemorySize * 1024) / 1GB, 2)

    $repoRoot = Split-Path -Parent $PSScriptRoot
    $driveLetter = ([System.IO.Path]::GetPathRoot($repoRoot)).Substring(0, 1)
    $disk = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
    $freeDiskGb = if ($disk) { [math]::Round($disk.Free / 1GB, 2) } else { $null }

    $cDisk = Get-PSDrive -Name "C" -ErrorAction SilentlyContinue
    $cFreeDiskGb = if ($cDisk) { [math]::Round($cDisk.Free / 1GB, 2) } else { $null }

    return [pscustomobject]@{
        FreeRamGb   = $freeRamGb
        TotalRamGb  = $totalRamGb
        RepoDrive   = "${driveLetter}:"
        RepoFreeGb  = $freeDiskGb
        CFreeGb     = $cFreeDiskGb
    }
}

function Test-DockerStatus {
    $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
    if (-not $dockerCmd) {
        return [pscustomobject]@{
            CliFound      = $false
            CliVersion    = $null
            DaemonRunning = $false
            ServerVersion = $null
            OsType        = $null
            Arch          = $null
            ImagePresent  = $false
            Error         = "Docker CLI ('docker') not found on PATH."
        }
    }

    $verRes = Invoke-NativeQuiet -FileName $dockerCmd.Source -Arguments @("--version")
    $infoRes = Invoke-NativeQuiet -FileName $dockerCmd.Source -Arguments @("info", "--format", "{{.ServerVersion}}|{{.OSType}}|{{.Architecture}}")

    $daemonRunning = ($infoRes.ExitCode -eq 0)
    $serverVersion = $null
    $osType = $null
    $arch = $null
    if ($daemonRunning -and $infoRes.StdOut) {
        $parts = $infoRes.StdOut -split '\|'
        if ($parts.Count -ge 1) { $serverVersion = $parts[0] }
        if ($parts.Count -ge 2) { $osType = $parts[1] }
        if ($parts.Count -ge 3) { $arch = $parts[2] }
    }

    $imagePresent = $false
    if ($daemonRunning) {
        $imgRes = Invoke-NativeQuiet -FileName $dockerCmd.Source -Arguments @("image", "inspect", $ImageName)
        $imagePresent = ($imgRes.ExitCode -eq 0)
    }

    return [pscustomobject]@{
        CliFound      = $true
        CliVersion    = $verRes.StdOut
        DaemonRunning = $daemonRunning
        ServerVersion = $serverVersion
        OsType        = $osType
        Arch          = $arch
        ImagePresent  = $imagePresent
        Error         = if (-not $daemonRunning) { $infoRes.StdErr } else { $null }
    }
}

function Show-Status {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $rattleSkill = Test-Path (Join-Path $repoRoot "skills\rattle\SKILL.md")
    $anttSkill = Test-Path (Join-Path $repoRoot "skills\antt\SKILL.md")
    $rattleNotice = Test-Path (Join-Path $repoRoot "skills\rattle\NOTICE")

    $res = Get-HostResources
    $docker = Test-DockerStatus

    Write-Output "=== ModelFusion Rattle / AnTT Runner Status ==="
    Write-Output ("Phase 1 Skills   : rattle={0}, antt={1}, NOTICE={2}" -f $rattleSkill, $anttSkill, $rattleNotice)
    Write-Output ("Host Memory      : {0} GB free / {1} GB total" -f $res.FreeRamGb, $res.TotalRamGb)
    if ($null -ne $res.RepoFreeGb) {
        Write-Output ("Host Disk ({0})   : {1} GB free" -f $res.RepoDrive, $res.RepoFreeGb)
    }
    if ($res.RepoDrive -ne "C:" -and $null -ne $res.CFreeGb) {
        Write-Output ("Host Disk (C:)   : {0} GB free" -f $res.CFreeGb)
    }

    if (-not $docker.CliFound) {
        Write-Output "Docker CLI       : NOT FOUND"
        Write-Output "Docker Daemon    : unavailable"
        Write-Output ("Rattle Image     : {0} -> ABSENT (Docker unavailable)" -f $ImageName)
    } else {
        Write-Output ("Docker CLI       : {0}" -f $docker.CliVersion)
        if ($docker.DaemonRunning) {
            Write-Output ("Docker Daemon    : RUNNING (server={0}, os={1}, arch={2})" -f $docker.ServerVersion, $docker.OsType, $docker.Arch)
            if ($docker.ImagePresent) {
                Write-Output ("Rattle Image     : {0} -> PRESENT (Phase 3 ready)" -f $ImageName)
            } else {
                Write-Output ("Rattle Image     : {0} -> NOT BUILT (Phase 3 optional 4-6h Bazel bootstrap not yet executed)" -f $ImageName)
            }
        } else {
            Write-Output ("Docker Daemon    : NOT RUNNING ({0})" -f $docker.Error)
            Write-Output ("Rattle Image     : {0} -> UNKNOWN (start Docker Desktop to inspect)" -f $ImageName)
        }
    }

    Write-Output "Container Policy : --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges:true (workspace :ro)"
}

function Show-MissingImageInstructions {
    [Console]::Error.WriteLine(@"
ERROR: Container image '$ImageName' is not built yet.

Rattle has no native Windows binary and requires an optional Phase 3 x86-64 Linux
Bazel monorepo bootstrap (~4-6 hours, ~32 GiB RAM) at pinned commit:
  $PinnedCommit

What is already available without Phase 3:
  - Phase 1 vendored Agent Skills: skills\rattle\SKILL.md and skills\antt\SKILL.md
  - Production formal verification provers in ModelFusion/RFCHunt (Lean 4, Z3, Kani, Verus, Dafny)

To build '$ImageName' (optional Phase 3), follow docs\RATTLE_INTEGRATION.md.
"@)
}

function Invoke-IsolatedRattle {
    param(
        [string]$WorkspacePath,
        [string[]]$CommandArgs
    )

    if (-not $WorkspacePath) {
        [Console]::Error.WriteLine("ERROR: Missing --workspace <TRUSTED_DIR>. Refusing to run without an explicit trusted directory.")
        exit 2
    }

    if (-not (Test-Path -Path $WorkspacePath -PathType Container)) {
        [Console]::Error.WriteLine("ERROR: Workspace directory does not exist: $WorkspacePath")
        exit 2
    }

    $resolvedWorkspace = (Resolve-Path -Path $WorkspacePath).Path
    $docker = Test-DockerStatus

    if (-not $docker.CliFound) {
        [Console]::Error.WriteLine("ERROR: Docker CLI ('docker') not found. Install/start Docker Desktop (WSL2 x86-64 Linux engine) first.")
        exit 1
    }

    if (-not $docker.DaemonRunning) {
        [Console]::Error.WriteLine("ERROR: Docker daemon is not running: $($docker.Error)")
        exit 1
    }

    if (-not $docker.ImagePresent) {
        Show-MissingImageInstructions
        exit 1
    }

    if ($docker.OsType -ne "linux") {
        [Console]::Error.WriteLine("ERROR: Docker daemon OSType is '$($docker.OsType)'. Rattle requires an x86-64 Linux container engine.")
        exit 1
    }

    Write-Warning "Rattle is an unmaintained, unaudited research preview. Ensure '$resolvedWorkspace' contains ONLY trusted code."

    $tempOutDir = Join-Path $env:TEMP ("rattle_out_" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tempOutDir -Force | Out-Null

    try {
        $dockerArgs = @(
            "run",
            "--rm",
            "--network=none",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--pids-limit=256",
            "-v", "${resolvedWorkspace}:/workspace:ro",
            "-v", "${tempOutDir}:/out:rw",
            "-w", "/workspace",
            $ImageName
        )
        if ($CommandArgs -and $CommandArgs.Count -gt 0) {
            $dockerArgs += $CommandArgs
        }

        & docker @dockerArgs
        exit $LASTEXITCODE
    }
    finally {
        Remove-Item -Path $tempOutDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Argument Parsing ---
$showStatus = $false
$showHelp = $false
$workspace = $null
$containerCmd = @()

$i = 0
while ($i -lt $args.Count) {
    $arg = [string]$args[$i]
    switch ($arg) {
        "--status" { $showStatus = $true; $i++ }
        "-Status"  { $showStatus = $true; $i++ }
        "--help"   { $showHelp = $true; $i++ }
        "-Help"    { $showHelp = $true; $i++ }
        "-h"       { $showHelp = $true; $i++ }
        "--workspace" {
            if ($i + 1 -ge $args.Count) {
                [Console]::Error.WriteLine("ERROR: Missing value for --workspace")
                exit 2
            }
            $workspace = [string]$args[$i + 1]
            $i += 2
        }
        "-Workspace" {
            if ($i + 1 -ge $args.Count) {
                [Console]::Error.WriteLine("ERROR: Missing value for -Workspace")
                exit 2
            }
            $workspace = [string]$args[$i + 1]
            $i += 2
        }
        "--" {
            if ($i + 1 -lt $args.Count) {
                $containerCmd = $args[($i + 1)..($args.Count - 1)]
            }
            $i = $args.Count
        }
        default {
            [Console]::Error.WriteLine("ERROR: Unknown argument: $arg. Run with --help for usage.")
            exit 2
        }
    }
}

if ($showHelp) {
    Show-Usage
    exit 0
}

if ($showStatus) {
    Show-Status
    exit 0
}

if ($workspace) {
    Invoke-IsolatedRattle -WorkspacePath $workspace -CommandArgs $containerCmd
}

Show-Usage
exit 0
