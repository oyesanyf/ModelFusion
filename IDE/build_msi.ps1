# HugOS IDE Signed MSI Packaging Script
# This script compiles, copies cli.exe, signs all binaries, generates a WiX manifest, and builds/signs the final MSI.

$PSScriptRoot = Split-Path -Parent -Path $MyInvocation.MyCommand.Definition
$vsCodePackDir = Join-Path (Split-Path $PSScriptRoot -Parent) "IDE\VSCode-win32-x64"
$pfxPath = Join-Path $PSScriptRoot "hugos-signing-cert.pfx"
$password = "HugOSPassword123!"
$env:PYTHONUNBUFFERED = "1"
if (Test-Path "C:\Python314\python.cmd") {
    function global:python { & "C:\Python314\python.cmd" @args }
}

# Ensure common tools are available in PATH
$toolDirs = @(
    "D:\tools\nodejs",
    "D:\tools\wix\PFiles64\WiX Toolset v5.0\bin",
    "C:\Users\oyesanyf\wix_tools\PFiles64\WiX Toolset v5.0\bin",
    (Join-Path $env:USERPROFILE ".dotnet\tools"),
    "D:\tools\gh\bin",
    "C:\Program Files\dotnet",
    "C:\Users\oyesanyf\AppData\Local\Microsoft\WinGet\Packages\BrechtSanders.WinLibs.POSIX.MSVCRT_Microsoft.Winget.Source_8wekyb3d8bbwe\mingw64\bin"
)
foreach ($td in $toolDirs) {
    if ((Test-Path $td) -and ($env:PATH -notlike "*$td*")) {
        $env:PATH = "$td;" + $env:PATH
    }
}

Write-Host "--------------------------------------------------------" -ForegroundColor Green
Write-Host "[START] Starting HugOS IDE Signed MSI Packaging Process" -ForegroundColor Green
Write-Host "--------------------------------------------------------" -ForegroundColor Green

# 0. Terminate any background HugOS, cliide, or stale wix processes to prevent locked file errors
Stop-Process -Name HugOS, cliide, wix, wixnative -Force -ErrorAction SilentlyContinue

# 1. Verify VSCode-win32-x64 directory exists
if (-not (Test-Path $vsCodePackDir)) {
    Write-Host "[ERROR] Packaged directory not found at: $vsCodePackDir" -ForegroundColor Red
    Write-Host "Please make sure the gulp package task (vscode-win32-x64) has finished." -ForegroundColor Yellow
    Exit 1
}
Write-Host "[OK] Resolved packaged VS Code directory at $vsCodePackDir" -ForegroundColor Green

# 2. Locate signtool.exe or setup PowerShell Set-AuthenticodeSignature
$signtoolPath = "C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
if (-not (Test-Path $signtoolPath)) {
    Write-Host "[INFO] Signtool not found at default path, searching Windows Kits..." -ForegroundColor Yellow
    $candidatePaths = @('C:\Program Files (x86)\Windows Kits', 'C:\Program Files\Windows Kits') | Where-Object { Test-Path $_ }
    if ($candidatePaths) {
        $signtoolPath = Get-ChildItem -Path $candidatePaths -Filter signtool.exe -Recurse -Depth 4 -ErrorAction SilentlyContinue | 
                        Where-Object { $_.FullName -like "*x64*" } | 
                        Select-Object -ExpandProperty FullName -First 1
    } else {
        $signtoolPath = $null
    }
}

if ($signtoolPath) {
    Write-Host "[OK] Using signtool at: $signtoolPath" -ForegroundColor Green
} else {
    Write-Host "[INFO] signtool.exe not found. Using native PowerShell Set-AuthenticodeSignature." -ForegroundColor Yellow
}

# 3. Code Signing Certificate Setup
$installCertScript = Join-Path (Split-Path $PSScriptRoot -Parent) "scripts\install_signing_cert.py"
if (Test-Path $installCertScript) {
    python $installCertScript
}

if (-not (Test-Path $pfxPath)) {
    Write-Host "[INFO] Creating a self-signed code signing certificate..." -ForegroundColor Yellow
    
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=HugOS IDE" -FriendlyName "HugOS Code Signing" -CertStoreLocation "Cert:\CurrentUser\My"
    $pwdSecure = ConvertTo-SecureString $password -AsPlainText -Force
    Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $pwdSecure
    
    Write-Host "[OK] Certificate created at: $pfxPath" -ForegroundColor Green
} else {
    Write-Host "[OK] Found existing signing certificate at $pfxPath" -ForegroundColor Green
}

$pwdSecure = ConvertTo-SecureString $password -AsPlainText -Force
$signCert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList $pfxPath, $pwdSecure

function Sign-FileWithCert {
    param([string]$FilePath)
    if ($signtoolPath) {
        for ($i = 0; $i -lt 2; $i++) {
            & $signtoolPath sign /f $pfxPath /p $password /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $FilePath 2>$null
            if ($LASTEXITCODE -eq 0) { return $true }
            & $signtoolPath sign /f $pfxPath /p $password /fd SHA256 $FilePath 2>$null
            if ($LASTEXITCODE -eq 0) { return $true }
            Start-Sleep -Seconds 1
        }
        return $false
    } else {
        for ($i = 0; $i -lt 2; $i++) {
            try {
                $res = Set-AuthenticodeSignature -FilePath $FilePath -Certificate $signCert -TimestampServer "http://timestamp.digicert.com" -HashAlgorithm SHA256 -ErrorAction SilentlyContinue
                if ($res -and $res.SignerCertificate) { return $true }
            } catch {}
            try {
                $res = Set-AuthenticodeSignature -FilePath $FilePath -Certificate $signCert -HashAlgorithm SHA256 -ErrorAction SilentlyContinue
                if ($res -and $res.SignerCertificate) { return $true }
            } catch {}
            Start-Sleep -Seconds 1
        }
        return $false
    }
}

# 4. Copy ModelFusion CLI (cli.exe and cliide.exe) into the packaged folder
$cliSrcPath = Join-Path (Split-Path $PSScriptRoot -Parent) "target\release\cli.exe"
if (-not (Test-Path $cliSrcPath)) {
    $cliSrcPath = Join-Path (Split-Path $PSScriptRoot -Parent) "target\release\cliide.exe"
}
if (-not (Test-Path $cliSrcPath)) {
    Write-Host "[ERROR] ModelFusion cliide.exe / cli.exe not found at $cliSrcPath. Run 'cargo build --release' first." -ForegroundColor Red
    Exit 1
}

$cliDestDir = Join-Path $vsCodePackDir "bin"
if (-not (Test-Path $cliDestDir)) {
    New-Item -ItemType Directory -Force -Path $cliDestDir | Out-Null
}

$cliIdeDestPath = Join-Path $cliDestDir "cliide.exe"
Copy-Item -Path $cliSrcPath -Destination $cliIdeDestPath -Force
$cliDestPath = Join-Path $cliDestDir "cli.exe"
Copy-Item -Path $cliSrcPath -Destination $cliDestPath -Force

$ideBinDir = Join-Path $PSScriptRoot "bin"
if (-not (Test-Path $ideBinDir)) { New-Item -ItemType Directory -Force -Path $ideBinDir | Out-Null }
Copy-Item -Path $cliSrcPath -Destination (Join-Path $ideBinDir "cliide.exe") -Force
Copy-Item -Path $cliSrcPath -Destination (Join-Path $ideBinDir "cli.exe") -Force
Write-Host "[OK] Copied ModelFusion CLI (cliide.exe and cli.exe) to: $cliDestDir and $ideBinDir" -ForegroundColor Green

# 4.1 Restore original Electron binary (Code.exe -> HugOS.exe)
# CRITICAL: Do NOT use the custom-built HugOS.exe here — it was compiled with a modified
# Electron resource table that breaks ICU data loading after any code signing.
# Instead, download the matching VSCode 1.126.0 release and use Code.exe verbatim.
# The HugOS branding is controlled entirely by product.json, NOT the binary.
$hugosExePath = Join-Path $vsCodePackDir "HugOS.exe"
$vscodeDlZip  = Join-Path $PSScriptRoot "vscode-1.126.0-win32-x64.zip"
$vscodeDlUrl  = "https://update.code.visualstudio.com/1.126.0/win32-x64-archive/stable"

# Check if current HugOS.exe has a valid (Microsoft) signature AND the versioned runtime dir exists
$exeSig = Get-AuthenticodeSignature $hugosExePath -ErrorAction SilentlyContinue
$versionedDirs = @(Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' })
$versionedComplete = ($versionedDirs.Count -gt 0) -and (Test-Path (Join-Path $vsCodePackDir "7e7950df89\locales\ms.pak"))
if ($exeSig.Status -ne 'Valid' -or $exeSig.SignerCertificate.Subject -notlike '*Microsoft*' -or -not $versionedComplete) {
    Write-Host "[INFO] Restoring Electron binary & versioned runtime from VSCode 1.126.0..." -ForegroundColor Yellow
    if (-not (Test-Path $vscodeDlZip)) {
        Write-Host "[INFO] Downloading VSCode 1.126.0 archive to $vscodeDlZip..." -ForegroundColor Yellow
        & curl.exe -fSL --retry 3 -o $vscodeDlZip $vscodeDlUrl
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $vscodeDlZip)) {
            Write-Host "[ERROR] Failed to download VSCode 1.126.0 archive from $vscodeDlUrl!" -ForegroundColor Red
            Exit 1
        }
    }
    $restoreScript = Join-Path $PSScriptRoot "restore_microsoft_signatures.py"
    if (Test-Path $restoreScript) {
        python $restoreScript
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[ERROR] restore_microsoft_signatures.py failed!" -ForegroundColor Red
            Exit 1
        }
    }
    Write-Host "[OK] Extracted versioned runtime and restored HugOS.exe via restore_microsoft_signatures.py" -ForegroundColor Green
    $versionedDirs = @(Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' })
    $versionedDir = $versionedDirs | Select-Object -First 1
    if ($versionedDir) {
        $destVersionedDir = $versionedDir.FullName

        # CRITICAL: Replace the versioned dir's product.json with HugOS branding.
        # The VSCode zip ships with product.json containing nameShort:"Code" / nameLong:"Visual Studio Code"
        # which OVERRIDES our resources/app/product.json and makes the IDE show VSCode branding.
        $versionedProductJson = Join-Path $destVersionedDir "resources\app\product.json"
        $authoritativePj = Join-Path $PSScriptRoot "patches\product.json"
        if (Test-Path $authoritativePj) {
            $vPjDir = Split-Path $versionedProductJson -Parent
            if (-not (Test-Path $vPjDir)) {
                New-Item -ItemType Directory -Force -Path $vPjDir | Out-Null
            }
            Copy-Item $authoritativePj $versionedProductJson -Force -ErrorAction Stop
            Write-Host "[OK] Replaced versioned product.json with authoritative HugOS product.json" -ForegroundColor Green
        }

        # CRITICAL: Copy our custom Copilot/ModelFusion extension into the versioned directory,
        # REPLACING the stock GitHub Copilot extension. Our custom extension has ModelFusion
        # settings, OpenEvolve, /security, and other HugOS-specific features.
        # The extension may be named 'copilot' (pre-rename) or 'modelfusion' (post-rename).
        $copilotExtSrc = Join-Path $vsCodePackDir "resources\app\extensions\copilot"
        $mfExtSrc = Join-Path $vsCodePackDir "resources\app\extensions\modelfusion"
        if (Test-Path $copilotExtSrc) {
            $destCopilot = Join-Path $destVersionedDir "resources\app\extensions\copilot"
            Remove-Item $destCopilot -Recurse -Force -ErrorAction SilentlyContinue
            Copy-Item $copilotExtSrc $destCopilot -Recurse -Force
            Write-Host "[OK] Replaced stock copilot extension with HugOS custom copilot extension" -ForegroundColor Green
        } elseif (Test-Path $mfExtSrc) {
            $destMF = Join-Path $destVersionedDir "resources\app\extensions\modelfusion"
            Copy-Item $mfExtSrc $destMF -Recurse -Force
            Write-Host "[OK] Copied modelfusion extension to versioned directory" -ForegroundColor Green
        } else {
            Write-Host "[WARNING] Neither copilot nor modelfusion extension found in source build!" -ForegroundColor Yellow
        }
    } else {
        Write-Host "[WARNING] No versioned runtime directory found in VSCode zip!" -ForegroundColor Yellow
    }

    Write-Host "[OK] Electron runtime data files synced" -ForegroundColor Green
    if ($extractDir -and (Test-Path $extractDir)) {
        Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue
    }
} else {
    Write-Host "[OK] HugOS.exe already has valid Microsoft signature - no restore needed" -ForegroundColor Green
}

# 4.2 Unconditionally deploy authoritative product.json from IDE/patches/product.json
# The patched product.json at IDE/patches/product.json is the authoritative source
# for HugOS branding, defaultChatAgent (GitHub.copilot-chat), extensionEnabledApiProposals, etc.
# This MUST be copied to both resources/app/product.json AND all versioned runtime directories
# unconditionally (whether or not Step 4.1 performed an Electron binary restore).
Write-Host "[INFO] Deploying authoritative product.json to packaged directory..." -ForegroundColor Yellow
$authoritativeProductJson = Join-Path $PSScriptRoot "patches\product.json"
if (-not (Test-Path $authoritativeProductJson)) {
    Write-Host "[ERROR] Authoritative product.json not found at: $authoritativeProductJson" -ForegroundColor Red
    Exit 1
}

# 1. Copy to root resources/app/product.json
$rootProductJson = Join-Path $vsCodePackDir "resources\app\product.json"
$rootPjDir = Split-Path $rootProductJson -Parent
if (-not (Test-Path $rootPjDir)) {
    New-Item -ItemType Directory -Force -Path $rootPjDir | Out-Null
}
Copy-Item -Path $authoritativeProductJson -Destination $rootProductJson -Force -ErrorAction Stop
Write-Host "[OK] Deployed authoritative product.json to: $rootProductJson" -ForegroundColor Green

# 2. Copy to all versioned runtime directories (e.g., 7e7950df89/resources/app/product.json)
$versionedDirs = @(Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' })
if ($versionedDirs.Count -eq 0) {
    Write-Host "[WARNING] No versioned runtime directories found in $vsCodePackDir!" -ForegroundColor Yellow
}
foreach ($vDir in $versionedDirs) {
    $vProductJson = Join-Path $vDir.FullName "resources\app\product.json"
    $vProductJsonDir = Split-Path $vProductJson -Parent
    if (-not (Test-Path $vProductJsonDir)) {
        New-Item -ItemType Directory -Force -Path $vProductJsonDir | Out-Null
    }
    Copy-Item -Path $authoritativeProductJson -Destination $vProductJson -Force -ErrorAction Stop
    Write-Host "[OK] Deployed authoritative product.json to versioned dir: $vProductJson" -ForegroundColor Green

    # CRITICAL: Deploy authoritative NLS localization tables to versioned dir
    # to guarantee exact 1:1 index alignment with workbench.desktop.main.js
    foreach ($nlsFile in @('nls.messages.js', 'nls.messages.json', 'nls.metadata.json', 'nls.keys.json')) {
        $rootNls = Join-Path $vsCodePackDir "resources\app\out\$nlsFile"
        $vNls = Join-Path $vDir.FullName "resources\app\out\$nlsFile"
        if (Test-Path $rootNls) {
            $vNlsDir = Split-Path $vNls -Parent
            if (-not (Test-Path $vNlsDir)) { New-Item -ItemType Directory -Force -Path $vNlsDir | Out-Null }
            Copy-Item -Path $rootNls -Destination $vNls -Force -ErrorAction Stop
            Write-Host "[OK] Deployed authoritative $nlsFile to versioned dir: $vNls" -ForegroundColor Green
        }
    }
}

# 4.5 Copy Pre-populated HF Models Database (hf_models.db) into the packaged folder
# Prefer the canonical seed database (1.18 MB) to prevent installer bloat and stay well below the 2 GB MSI cabinet limit.
$canonicalSeedDb = Join-Path (Split-Path $PSScriptRoot -Parent) "db\hf_models.db"
if (Test-Path $canonicalSeedDb) {
    $dbSrcPath = $canonicalSeedDb
} else {
    $candidateDbs = @(
        (Join-Path $PSScriptRoot "db\hf_models.db"),
        "$env:LOCALAPPDATA\HugOS IDE\db\hf_models.db",
        "$env:LOCALAPPDATA\ModelFusion\db\hf_models.db"
    )
    $dbSrcPath = $candidateDbs | Where-Object { (Test-Path $_) -and (Get-Item $_).Length -gt 50000 } | Select-Object -First 1
}
if (-not $dbSrcPath) {
    $dbSrcPath = Join-Path (Split-Path $PSScriptRoot -Parent) "db\hf_models.db"
}
if (Test-Path $dbSrcPath) {
    $dbDestDir = Join-Path $vsCodePackDir "db"
    if (-not (Test-Path $dbDestDir)) {
        New-Item -ItemType Directory -Force -Path $dbDestDir | Out-Null
    }
    $dbDestPath = Join-Path $dbDestDir "hf_models.db"
    if (-not (Test-Path $dbDestPath) -or (Get-Item $dbDestPath).Length -ne (Get-Item $dbSrcPath).Length) {
        Write-Host "[INFO] Copying pre-populated models database to installer package ($dbSrcPath)..." -ForegroundColor Yellow
        Copy-Item -Path $dbSrcPath -Destination $dbDestPath -Force
        Write-Host "[OK] Copied ModelFusion Database to: $dbDestPath ($( (Get-Item $dbDestPath).Length ) bytes)" -ForegroundColor Green
    } else {
        Write-Host "[OK] ModelFusion Database already up to date at: $dbDestPath" -ForegroundColor Green
    }

    # Clean up duplicate bin\db directory if present to prevent cabinet overflow
    $binDbDestDir = Join-Path $vsCodePackDir "bin\db"
    if (Test-Path $binDbDestDir) {
        Remove-Item -Path $binDbDestDir -Recurse -Force -ErrorAction SilentlyContinue
    }
} else {
    Write-Host "[WARNING] Pre-populated database not found at $dbSrcPath. Packaging without pre-populated DB." -ForegroundColor Yellow
}
# 4.58 Copy HugOS Browser / Agent Capabilities UI assets into installer package
$browserUiSrc = Join-Path (Split-Path $PSScriptRoot -Parent) "browser\ui"
if (Test-Path $browserUiSrc) {
    Write-Host "[INFO] Copying authoritative browser UI assets to installer package..." -ForegroundColor Yellow
    $uiTargets = @(
        (Join-Path $vsCodePackDir "ui"),
        (Join-Path $vsCodePackDir "browser\ui")
    )
    foreach ($target in $uiTargets) {
        if (-not (Test-Path $target)) {
            New-Item -ItemType Directory -Force -Path $target | Out-Null
        }
        Copy-Item -Path "$browserUiSrc\*" -Destination $target -Force -Recurse
        Write-Host "[OK] Copied browser UI assets to: $target" -ForegroundColor Green
    }
}

$browserRootSrc = Join-Path (Split-Path $PSScriptRoot -Parent) "browser"
$vsCodeBrowserDir = Join-Path $vsCodePackDir "browser"
if (-not (Test-Path $vsCodeBrowserDir)) {
    New-Item -ItemType Directory -Force -Path $vsCodeBrowserDir | Out-Null
}
$arServerSrc = Join-Path $browserRootSrc "autoresearch_server.py"
if (Test-Path $arServerSrc) {
    Copy-Item -Path $arServerSrc -Destination (Join-Path $vsCodeBrowserDir "autoresearch_server.py") -Force
    Write-Host "[OK] Copied autoresearch_server.py to: $vsCodeBrowserDir" -ForegroundColor Green
}
$arTplSrc = Join-Path $browserRootSrc "autoresearch_template"
if (Test-Path $arTplSrc) {
    $arTplDst = Join-Path $vsCodeBrowserDir "autoresearch_template"
    if (-not (Test-Path $arTplDst)) {
        New-Item -ItemType Directory -Force -Path $arTplDst | Out-Null
    }
    Get-ChildItem -Path $arTplSrc -File | Where-Object { $_.Extension -notin @('.pyc', '.pyo') } | ForEach-Object {
        Copy-Item -Path $_.FullName -Destination (Join-Path $arTplDst $_.Name) -Force
    }
    Get-ChildItem -Path $arTplDst -Recurse -Directory -Filter "__pycache__" -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] Copied autoresearch_template to: $arTplDst" -ForegroundColor Green
}

# 4.6 Copy Python helper scripts into the packaged folder
$scriptsSrcPath = Join-Path (Split-Path $PSScriptRoot -Parent) "src\scripts"
if (Test-Path $scriptsSrcPath) {
    $scriptsDestDir = Join-Path $vsCodePackDir "src\scripts"
    if (-not (Test-Path $scriptsDestDir)) {
        New-Item -ItemType Directory -Force -Path $scriptsDestDir | Out-Null
    }
    Write-Host "[INFO] Copying python helper scripts to installer package..." -ForegroundColor Yellow
    Copy-Item -Path "$scriptsSrcPath\*" -Destination $scriptsDestDir -Force -Recurse
    Write-Host "[OK] Copied python helper scripts to: $scriptsDestDir" -ForegroundColor Green
}

# 4.61 Stage ModelFusion <-> RFCHunt bridge CLI scripts into packaged folder
$rootScriptsDir = Join-Path (Split-Path $PSScriptRoot -Parent) "scripts"
$bridgeCliSrc = Join-Path $rootScriptsDir "rfchunt_bridge_cli.py"
$syncLocalSrc = Join-Path $rootScriptsDir "sync_rfchunt_local.py"
$packRootScriptsDir = Join-Path $vsCodePackDir "scripts"
$packAppScriptsDir = Join-Path $vsCodePackDir "resources\app\scripts"
foreach ($sTargetDir in @($packRootScriptsDir, $packAppScriptsDir)) {
    if (-not (Test-Path $sTargetDir)) {
        New-Item -ItemType Directory -Force -Path $sTargetDir | Out-Null
    }
    if (Test-Path $bridgeCliSrc) {
        Copy-Item -Path $bridgeCliSrc -Destination (Join-Path $sTargetDir "rfchunt_bridge_cli.py") -Force
    }
    if (Test-Path $syncLocalSrc) {
        Copy-Item -Path $syncLocalSrc -Destination (Join-Path $sTargetDir "sync_rfchunt_local.py") -Force
    }
}
if (Test-Path $bridgeCliSrc) {
    Write-Host "[OK] Staged rfchunt_bridge_cli.py into packaged scripts/ and resources/app/scripts/" -ForegroundColor Green
}

# 4.65 Copy ReST-RL subsystem and config into packaged folders (root and all versioned runtimes)
$restRlSrc = Join-Path $PSScriptRoot "rest_rl"
if (Test-Path $restRlSrc) {
    Write-Host "[INFO] Copying ReST-RL subsystem into packaged distributions..." -ForegroundColor Yellow
    $restRlTargets = @(
        Join-Path $vsCodePackDir "resources\app\rest_rl"
    )
    $verDirsForRl = Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }
    foreach ($vd in $verDirsForRl) {
        $restRlTargets += (Join-Path $vd.FullName "resources\app\rest_rl")
    }

    foreach ($rlDst in $restRlTargets) {
        if (-not (Test-Path $rlDst)) {
            New-Item -ItemType Directory -Force -Path $rlDst | Out-Null
        }
        Copy-Item -Path "$restRlSrc\*" -Destination $rlDst -Recurse -Force
        # Clean temporary Python cache artifacts
        @('__pycache__', '.pytest_cache') | ForEach-Object {
            $unwanted = Join-Path $rlDst $_
            if (Test-Path $unwanted) {
                Remove-Item $unwanted -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        Get-ChildItem -Path $rlDst -Recurse -Directory -Filter "__pycache__" -ErrorAction SilentlyContinue |
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Get-ChildItem -Path $rlDst -Recurse -Filter "*.pyc" -ErrorAction SilentlyContinue |
            Remove-Item -Force -ErrorAction SilentlyContinue

        # Verification assertion gate checking that config.json and daemon exist
        if (-not (Test-Path (Join-Path $rlDst "config.json"))) {
            Write-Error "[ASSERTION FAILED] ReST-RL config.json missing after packaging: $rlDst\config.json"
            exit 1
        }
        if (-not (Test-Path (Join-Path $rlDst "rest_rl_daemon.py"))) {
            Write-Error "[ASSERTION FAILED] ReST-RL daemon missing after packaging: $rlDst\rest_rl_daemon.py"
            exit 1
        }
        Write-Host "[OK] Synced and verified ReST-RL subsystem to: $rlDst" -ForegroundColor Green
    }
}

# 4.7 Ensure conpty.dll and OpenConsole.exe are copied to node-pty build folder
$conptyDestDir = Join-Path $vsCodePackDir "resources\app\node_modules\node-pty\build\Release\conpty"
if (-not (Test-Path $conptyDestDir)) {
    New-Item -ItemType Directory -Force -Path $conptyDestDir | Out-Null
}
$conptySrcFolder = Join-Path (Split-Path $PSScriptRoot -Parent) "IDE\vscode\node_modules\node-pty\third_party\conpty\1.25.260303002\win10-x64"
if (Test-Path $conptySrcFolder) {
    Write-Host "[INFO] Copying conpty binaries to packaged node-pty folder..." -ForegroundColor Yellow
    Copy-Item -Path "$conptySrcFolder\*" -Destination $conptyDestDir -Force
    Write-Host "[OK] Copied conpty binaries to: $conptyDestDir" -ForegroundColor Green
}

# 4.85 Apply native module stubs (no prebuilt .node binaries shipped with build)
# These stubs replace @vscode/policy-watcher, @vscode/spdlog, @vscode/windows-mutex
# with no-op JS implementations so the IDE starts without native Electron bindings.
$stubsDir = Join-Path $PSScriptRoot "patches\native_stubs"
if (Test-Path $stubsDir) {
    $stubMap = @{
        "@vscode_policy-watcher_index.js" = "resources\app\node_modules\@vscode\policy-watcher\index.js"
        "@vscode_spdlog_index.js"         = "resources\app\node_modules\@vscode\spdlog\index.js"
        "@vscode_windows-mutex_index.js"  = "resources\app\node_modules\@vscode\windows-mutex\index.js"
    }
    $stubBaseDirs = @($vsCodePackDir)
    $verDirsForStubs = Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }
    foreach ($vd in $verDirsForStubs) {
        $stubBaseDirs += $vd.FullName
    }
    $localAppIde = Join-Path $env:LOCALAPPDATA "HugOS IDE"
    if (Test-Path $localAppIde) {
        $stubBaseDirs += $localAppIde
        $localVerDirs = Get-ChildItem $localAppIde -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }
        foreach ($lvd in $localVerDirs) {
            $stubBaseDirs += $lvd.FullName
        }
    }
    foreach ($baseDir in $stubBaseDirs) {
        foreach ($stub in $stubMap.GetEnumerator()) {
            $stubSrc = Join-Path $stubsDir $stub.Key
            $stubDst = Join-Path $baseDir $stub.Value
            if ((Test-Path $stubSrc) -and (Test-Path (Split-Path $stubDst -Parent))) {
                Copy-Item $stubSrc $stubDst -Force
                Write-Host "[OK] Applied native stub: $stubDst" -ForegroundColor Green
            }
        }
    }
} else {
    Write-Host "[WARNING] Native stubs directory not found at $stubsDir - IDE may fail to start." -ForegroundColor Yellow
}

# 4.8 Clean up any large local ov_models from packaged directory to prevent exceeding 2 GB MSI limit
$ovDestDir = Join-Path $vsCodePackDir "ov_models"
if (Test-Path $ovDestDir) {
    Remove-Item -Path $ovDestDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] Cleaned up ov_models directory from packaged staging." -ForegroundColor Green
}

# 4.9 Patch extensionHostProcess.js to accept ModelFusion as default vendor
# VS Code's getDefaultLanguageModel() hardcodes vendor === "copilot" which blocks our
# "modelfusion" vendor from being found as the default. This patch removes that vendor
# check so any model with isDefaultForLocation.panel = true becomes the default model.
Write-Host "[INFO] Patching extensionHostProcess.js to accept ModelFusion vendor..." -ForegroundColor Yellow
$versionedDirs = @(Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' })
$ejsCandidates = @(Join-Path $vsCodePackDir "resources\app\out\vs\workbench\api\node\extensionHostProcess.js")
foreach ($vd in $versionedDirs) {
    $ejsCandidates += (Join-Path $vd.FullName "resources\app\out\vs\workbench\api\node\extensionHostProcess.js")
}
$ejsPatterns = $ejsCandidates | Where-Object { Test-Path $_ } | Get-Item
foreach ($ejsFile in $ejsPatterns) {
    $ejsContent = Get-Content $ejsFile.FullName -Raw
    $vendorCheckOld = 'r.metadata.isDefaultForLocation.panel&&r.metadata.vendor===Yl'
    $vendorCheckNew = 'r.metadata.isDefaultForLocation.panel'
    if ($ejsContent.Contains($vendorCheckOld)) {
        $ejsContent = $ejsContent.Replace($vendorCheckOld, $vendorCheckNew)
        Set-Content $ejsFile.FullName -Value $ejsContent -NoNewline
        Write-Host "[OK] Patched vendor check in: $($ejsFile.FullName)" -ForegroundColor Green
    } else {
        Write-Host "[SKIP] Vendor check already patched or not found in: $($ejsFile.FullName)" -ForegroundColor Yellow
    }
}

# 4.95 Strip checksums from product.json to prevent "corrupt installation" warning
# When product.json contains a checksums block, VS Code validates file hashes at startup.
# Our patches naturally change file hashes, so we remove the block to avoid false alarms.
Write-Host "[INFO] Stripping checksums from product.json..." -ForegroundColor Yellow
$pjCandidates = @(Join-Path $vsCodePackDir "resources\app\product.json")
foreach ($vd in $versionedDirs) {
    $pjCandidates += (Join-Path $vd.FullName "resources\app\product.json")
}
$productJsonFiles = $pjCandidates | Where-Object { Test-Path $_ } | Get-Item
foreach ($pjFile in $productJsonFiles) {
    $pjObj = Get-Content $pjFile.FullName -Raw | ConvertFrom-Json
    if ($pjObj.checksums) {
        $pjObj.PSObject.Properties.Remove('checksums')
        [System.IO.File]::WriteAllText($pjFile.FullName, ($pjObj | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "[OK] Removed checksums from: $($pjFile.FullName)" -ForegroundColor Green
    }
}

# 4.96 Disable GitHub login prompts - HugOS uses local ModelFusion, not GitHub Copilot auth
Write-Host "[INFO] Disabling GitHub login prompts..." -ForegroundColor Yellow
foreach ($pjFile in $productJsonFiles) {
    $pjObj = Get-Content $pjFile.FullName -Raw | ConvertFrom-Json
    $changed = $false

    # Remove the GitHub auth provider requirement from defaultChatAgent
    if ($pjObj.defaultChatAgent -and ($pjObj.defaultChatAgent.providerExtensionId -or $pjObj.defaultChatAgent.signUpUrl -or $pjObj.defaultChatAgent.entitlementUrl)) {
        $pjObj.defaultChatAgent.providerExtensionId = ""
        $pjObj.defaultChatAgent.entitlementUrl = ""
        $pjObj.defaultChatAgent.entitlementSignupLimitedUrl = ""
        $pjObj.defaultChatAgent.tokenEntitlementUrl = ""
        $pjObj.defaultChatAgent.signUpUrl = ""
        $changed = $true
    }

    if ($changed) {
        # Retain trustedExtensionAuthAccess from authoritative product.json (required for copilot-chat)
        [System.IO.File]::WriteAllText($pjFile.FullName, ($pjObj | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "[OK] Disabled GitHub auth in: $($pjFile.FullName)" -ForegroundColor Green
    } else {
        Write-Host "[INFO] GitHub auth already disabled in: $($pjFile.FullName)" -ForegroundColor Green
    }
}

# Ensure GitHub authentication is optional (no forced popups, but available if desired)
$patchOptGithub = Join-Path $PSScriptRoot "patch_optional_github.py"
if (Test-Path $patchOptGithub) {
    python $patchOptGithub
    Write-Host "[OK] Configured optional GitHub authentication (popups suppressed, login available)" -ForegroundColor Green
}

# Inject default settings to suppress any remaining auth/login prompts
$defaultSettingsDir = Join-Path $vsCodePackDir "resources\app\out\vs\platform\configuration\common"
if (-not (Test-Path $defaultSettingsDir)) {
    $defaultSettingsDir = Join-Path $vsCodePackDir "resources\app"
}
$machineSettingsPath = Join-Path $vsCodePackDir "resources\app\product-default-settings.json"
$defaultSettings = @{
    "chat.agent.enabled" = $true
    "chat.utilityModel" = "modelfusion/modelfusion-local"
    "chat.utilitySmallModel" = "modelfusion/modelfusion-local"
    "hugos.modelfusion.fusion" = $true
    "hugos.modelfusion.fusionModels" = 2
    "modelfusion.enableFusion" = $true
    "modelfusion.fusionModels" = 2
    "modelfusion.fusionMode" = "speculative"
    "modelfusion.activeModel" = "modelfusion_auto"
    "modelfusion.consensusThreshold" = 0.75
    "github.copilot.enable" = @{ "*" = $false }
    "github.gitAuthentication" = $false
    "git.autofetch" = $false
    "workbench.accounts.experimental.showEntitlements" = $false
    "workbench.enableExperiments" = $false
    "telemetry.telemetryLevel" = "off"
    "update.mode" = "none"
    "update.enableWindowsBackgroundUpdates" = $false
    "update.showReleaseNotes" = $false
    "extensions.autoCheckUpdates" = $false
    "extensions.autoUpdate" = $false
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($machineSettingsPath, ($defaultSettings | ConvertTo-Json -Depth 10), $utf8NoBom)
Write-Host "[OK] Injected default settings to suppress login prompts: $machineSettingsPath" -ForegroundColor Green

# Also deploy product-default-settings.json to all versioned runtime directories
$verDirsForPds = Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }
foreach ($vd in $verDirsForPds) {
    $vSettingsDir = Join-Path $vd.FullName "resources\app"
    if (Test-Path $vSettingsDir) {
        $vSettingsPath = Join-Path $vSettingsDir "product-default-settings.json"
        [System.IO.File]::WriteAllText($vSettingsPath, ($defaultSettings | ConvertTo-Json -Depth 10), $utf8NoBom)
        Write-Host "[OK] Injected default settings to versioned runtime: $vSettingsPath" -ForegroundColor Green
    }
}

# 4.965 Sync ModelFusion / Copilot extension and AVO framework into packaged distributions
Write-Host "[INFO] Syncing custom copilot extension and AVO into packaged folder..." -ForegroundColor Yellow
$srcExtDir = Join-Path $PSScriptRoot "vscode\extensions\copilot"
$targetExtDirs = @(
    Join-Path $vsCodePackDir "resources\app\extensions\copilot"
)
# Also target versioned runtime directories if present
$verDirs = Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }
foreach ($vd in $verDirs) {
    $targetExtDirs += (Join-Path $vd.FullName "resources\app\extensions\copilot")
}
# Ensure source extension.js is valid and non-empty
$srcExtJs = Join-Path $srcExtDir "dist\extension.js"
if (-not (Test-Path $srcExtJs) -or (Get-Item $srcExtJs).Length -eq 0) {
    $fallbackExtJs = Join-Path $vsCodePackDir "resources\app\extensions\copilot\dist\extension.js"
    if ((Test-Path $fallbackExtJs) -and (Get-Item $fallbackExtJs).Length -gt 1MB) {
        Write-Host "[RECOVERY] Restoring source extension.js from $fallbackExtJs..." -ForegroundColor Yellow
        $distSrcDir = Split-Path $srcExtJs -Parent
        if (-not (Test-Path $distSrcDir)) { New-Item -ItemType Directory -Force -Path $distSrcDir | Out-Null }
        Copy-Item $fallbackExtJs $srcExtJs -Force
    }
}

foreach ($tDir in $targetExtDirs) {
    if (-not (Test-Path $tDir)) {
        New-Item -ItemType Directory -Force -Path $tDir | Out-Null
    }
    # Sync dist/
    $distSrc = Join-Path $srcExtDir "dist"
    $distDst = Join-Path $tDir "dist"
    if (Test-Path $distSrc) {
        if (-not (Test-Path $distDst)) { New-Item -ItemType Directory -Force -Path $distDst | Out-Null }
        Copy-Item -Path "$distSrc\*" -Destination $distDst -Recurse -Force
    }
    # Sync package.json
    $pkgSrc = Join-Path $srcExtDir "package.json"
    if (Test-Path $pkgSrc) {
        Copy-Item -Path $pkgSrc -Destination (Join-Path $tDir "package.json") -Force
    }
    # Sync assets/prompts/skills/ (both extension-local and git-tracked repo skills/)
    $skillsDst = Join-Path $tDir "assets\prompts\skills"
    $skillsSrc = Join-Path $srcExtDir "assets\prompts\skills"
    if (Test-Path $skillsSrc) {
        if (-not (Test-Path $skillsDst)) { New-Item -ItemType Directory -Force -Path $skillsDst | Out-Null }
        Copy-Item -Path "$skillsSrc\*" -Destination $skillsDst -Recurse -Force
    }
    $trackedSkillsSrc = Join-Path (Split-Path $PSScriptRoot -Parent) "skills"
    if (Test-Path $trackedSkillsSrc) {
        if (-not (Test-Path $skillsDst)) { New-Item -ItemType Directory -Force -Path $skillsDst | Out-Null }
        Copy-Item -Path "$trackedSkillsSrc\*" -Destination $skillsDst -Recurse -Force
    }
    # Sync avo/
    $avoSrc = Join-Path $srcExtDir "avo"
    $avoDst = Join-Path $tDir "avo"
    $avoDest = $avoDst
    if (Test-Path $avoSrc) {
        if (-not (Test-Path $avoDst)) { New-Item -ItemType Directory -Force -Path $avoDst | Out-Null }
        Copy-Item -Path "$avoSrc\*" -Destination $avoDst -Recurse -Force

        # Exclude .git, runs, __pycache__, and temporary artifacts from packaging
        @('.git', '.claude', 'runs', '__pycache__', '.pytest_cache', '.venv') | ForEach-Object {
            $unwanted = Join-Path $avoDest $_
            if (Test-Path $unwanted) {
                Remove-Item $unwanted -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        Get-ChildItem -Path $avoDest -Recurse -Directory -Filter "__pycache__" -ErrorAction SilentlyContinue |
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Get-ChildItem -Path $avoDest -Recurse -Filter "*.pyc" -ErrorAction SilentlyContinue |
            Remove-Item -Force -ErrorAction SilentlyContinue

        # Verification assertion gate checking that Test-Path "$avoDest\src\avo\cli.py" passes
        if (-not (Test-Path "$avoDest\src\avo\cli.py")) {
            Write-Error "[ASSERTION FAILED] AVO CLI entrypoint missing after packaging: $avoDest\src\avo\cli.py"
            exit 1
        }
        Write-Host "[OK] Verified AVO CLI entrypoint at: $avoDest\src\avo\cli.py" -ForegroundColor Green
    }
    Write-Host "[OK] Synced extension dist and avo to: $tDir" -ForegroundColor Green
}

# 4.97 Apply ModelFusion extension patches (Slash Commands, @agent routing, OpenEvolve diffs)
Write-Host "[INFO] Applying extension slash command and OpenEvolve patches..." -ForegroundColor Yellow
$registerRlScript = Join-Path $PSScriptRoot "register_rest_rl_commands.py"
if (Test-Path $registerRlScript) {
    python $registerRlScript
    Write-Host "[OK] Registered ReST-RL slash commands in package.json" -ForegroundColor Green
}
$fixSlashScript = Join-Path $PSScriptRoot "fix_slash_commands.py"
if (Test-Path $fixSlashScript) {
    python $fixSlashScript
    Write-Host "[OK] Applied slash command patches" -ForegroundColor Green
}
$patchDataScienceScript = Join-Path $PSScriptRoot "patch_data_science_commands.py"
if (Test-Path $patchDataScienceScript) {
    python $patchDataScienceScript
    Write-Host "[OK] Applied data science fast interception patches" -ForegroundColor Green
}
$patchEvolveScript = Join-Path $PSScriptRoot "patch_evolve_save.py"
if (Test-Path $patchEvolveScript) {
    python $patchEvolveScript
    Write-Host "[OK] Applied OpenEvolve display & save patches" -ForegroundColor Green
}
$patchApplyCodeblockScript = Join-Path $PSScriptRoot "patch_apply_codeblock.py"
if (Test-Path $patchApplyCodeblockScript) {
    python $patchApplyCodeblockScript "$vsCodePackDir" --skip-installed
    Write-Host "[OK] Applied code block apply and auto-save patches" -ForegroundColor Green
}
$patchFusionScript = Join-Path $PSScriptRoot "patch_evolution_fusion.py"
if (Test-Path $patchFusionScript) {
    python $patchFusionScript
    Write-Host "[OK] Applied evolution multi-model fusion patches" -ForegroundColor Green
}
$patchAvoOutputScript = Join-Path $PSScriptRoot "patch_avo_output.py"
if (Test-Path $patchAvoOutputScript) {
    python $patchAvoOutputScript "$vsCodePackDir" --skip-installed
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_avo_output script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied AVO output reporting & diagnostic patches" -ForegroundColor Green
}
$patchProductJsonScript = Join-Path $PSScriptRoot "patch_product_json.py"
if (Test-Path $patchProductJsonScript) {
    python $patchProductJsonScript "$vsCodePackDir"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] product.json patch script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied product.json alignment and API proposals" -ForegroundColor Green
}

$verifyProductJsonScript = Join-Path $PSScriptRoot "verify_product_json.ps1"
if (Test-Path $verifyProductJsonScript) {
    $hasVerDir = @(Get-ChildItem $vsCodePackDir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' }).Count -gt 0
    & powershell -ExecutionPolicy Bypass -File $verifyProductJsonScript -PackDir $vsCodePackDir -CheckInstalled $false -RequireVersionedDir $hasVerDir
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] product.json verification failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Verified product.json configuration successfully" -ForegroundColor Green
}

# 4.975 Apply workbench.desktop.main.js chat enablement patches
Write-Host "[INFO] Applying workbench chat enablement patches..." -ForegroundColor Yellow
$patchWorkbenchScript = Join-Path $PSScriptRoot "patch_workbench.py"
if (Test-Path $patchWorkbenchScript) {
    python $patchWorkbenchScript "$vsCodePackDir" --skip-installed
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] workbench patch script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied workbench chat enablement patches" -ForegroundColor Green
}

# 4.976 Apply utility model preset & BYOK popup suppression patches
Write-Host "[INFO] Applying utility model preset and BYOK popup suppression patches..." -ForegroundColor Yellow
$patchUtilityScript = Join-Path $PSScriptRoot "patch_utility_models.py"
if (Test-Path $patchUtilityScript) {
    python $patchUtilityScript "$vsCodePackDir" --skip-installed
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_utility_models script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied utility model preset and BYOK popup suppression patches" -ForegroundColor Green
}

# 4.977 Apply Ollama PATH and hardware scaling patches
Write-Host "[INFO] Applying Ollama PATH and hardware scaling patches..." -ForegroundColor Yellow
$patchOllamaScript = Join-Path $PSScriptRoot "patch_ollama_path.py"
if (Test-Path $patchOllamaScript) {
    python $patchOllamaScript "$vsCodePackDir" --skip-installed
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_ollama_path script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
}

# 4.978 Apply windowsHide: true to all child_process executions in extension.js
Write-Host "[INFO] Applying windowsHide: true to extension.js..." -ForegroundColor Yellow
$patchExtHiddenScript = Join-Path $PSScriptRoot "patch_extension_hidden.py"
if (Test-Path $patchExtHiddenScript) {
    python $patchExtHiddenScript
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_extension_hidden script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied windowsHide: true patches across extension.js" -ForegroundColor Green
}

# 4.979 Apply single-instance false-positive suppression patches
Write-Host "[INFO] Applying single-instance false-positive suppression patches..." -ForegroundColor Yellow
$patchSingleInstanceScript = Join-Path $PSScriptRoot "patch_single_instance.py"
if (Test-Path $patchSingleInstanceScript) {
    python $patchSingleInstanceScript
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_single_instance script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied single-instance false-positive suppression patches" -ForegroundColor Green
}

# 4.980 Apply cliide binary resolution patches to extension.js
Write-Host "[INFO] Applying cliide binary resolution patches to extension.js..." -ForegroundColor Yellow
$patchCliideScript = Join-Path $PSScriptRoot "patch_cliide.py"
if (Test-Path $patchCliideScript) {
    python $patchCliideScript
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_cliide script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied cliide binary resolution patches across extension.js" -ForegroundColor Green
}

# 4.981 Apply Visual Canvas patches to extension.js
Write-Host "[INFO] Applying Visual Canvas patches to extension.js..." -ForegroundColor Yellow
$patchVisualCanvasScript = Join-Path $PSScriptRoot "patch_visual_canvas.py"
if (Test-Path $patchVisualCanvasScript) {
    python $patchVisualCanvasScript
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_visual_canvas script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied Visual Canvas patches and verified 4-way parity across extension.js" -ForegroundColor Green
}

# 4.982 Apply Language Model Availability Guard & Error Shielding patches
Write-Host "[INFO] Applying Language Model Availability Guard & Error Shielding patches..." -ForegroundColor Yellow
$patchLmAvailScript = Join-Path $PSScriptRoot "patch_language_model_availability.py"
if (Test-Path $patchLmAvailScript) {
    python $patchLmAvailScript
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_language_model_availability script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied Language Model Availability Guard across extension & ExtensionHost bundles" -ForegroundColor Green
}
$patchErrShieldScript = Join-Path $PSScriptRoot "patch_error_shielding.py"
if (Test-Path $patchErrShieldScript) {
    python $patchErrShieldScript --force-validate
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_error_shielding script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied Error Shielding across extension bundles" -ForegroundColor Green
}

# 4.9825 Stage bundled mcp\rfchunt runtime into $vsCodePackDir\resources\app\mcp\rfchunt
$repoRootDir = Split-Path $PSScriptRoot -Parent
$srcRfcHuntDir = Join-Path $repoRootDir "mcp\rfchunt"
$dstRfcHuntDir = Join-Path $vsCodePackDir "resources\app\mcp\rfchunt"
if (Test-Path $srcRfcHuntDir) {
    Write-Host "[INFO] Staging bundled mcp\rfchunt into $dstRfcHuntDir..." -ForegroundColor Yellow
    if (Test-Path $dstRfcHuntDir) {
        Remove-Item -Path $dstRfcHuntDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    New-Item -ItemType Directory -Force -Path $dstRfcHuntDir | Out-Null
    $rcLog = & robocopy $srcRfcHuntDir $dstRfcHuntDir /E /NFL /NDL /NJH /NJS /NC /NS /NP `
        /XD __pycache__ .venv venv *-venv .pytest* logs runs keys .git .lake .mypy_cache .ruff_cache `
            (Join-Path $srcRfcHuntDir "bin") (Join-Path $srcRfcHuntDir "rfcs") `
            (Join-Path $srcRfcHuntDir "tools\bin") (Join-Path $srcRfcHuntDir "tools\go") `
            (Join-Path $srcRfcHuntDir "tools\cargo") (Join-Path $srcRfcHuntDir "tools\npm") `
            (Join-Path $srcRfcHuntDir "tools\zap") (Join-Path $srcRfcHuntDir "tools\cyberstrike-ai") `
        /XF *.pyc *.pyo *.db *.db-* *.sqlite* .env .env.local *token*.json *.zip *.tar.gz *.tgz .autoprovision.lock caido-cli.exe 2>&1
    $rcExit = $LASTEXITCODE
    if ($rcExit -ge 8) {
        Write-Host "[ERROR] Failed to stage mcp\rfchunt (robocopy exit=$rcExit): $rcLog" -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Staged mcp\rfchunt into $dstRfcHuntDir (robocopy exit=$rcExit)" -ForegroundColor Green
    $srcLeanOracle = Join-Path $srcRfcHuntDir "formal\lean4\.lake\build\bin\rfchunt-lean-oracle.exe"
    if (-not (Test-Path $srcLeanOracle)) {
        $srcLeanOracle = Join-Path $srcRfcHuntDir "tools\bin\rfchunt-lean-oracle.exe"
    }
    if (Test-Path $srcLeanOracle) {
        $dstLeanBin = Join-Path $dstRfcHuntDir "formal\lean4\.lake\build\bin"
        $dstToolsBin = Join-Path $dstRfcHuntDir "tools\bin"
        New-Item -ItemType Directory -Force -Path $dstLeanBin, $dstToolsBin | Out-Null
        Copy-Item -Path $srcLeanOracle -Destination (Join-Path $dstLeanBin "rfchunt-lean-oracle.exe") -Force
        Copy-Item -Path $srcLeanOracle -Destination (Join-Path $dstToolsBin "rfchunt-lean-oracle.exe") -Force
        Write-Host "[OK] Staged compiled LeanGate oracle rfchunt-lean-oracle.exe into packaged mcp\rfchunt" -ForegroundColor Green
    }
    foreach ($reqRfcFile in @("engine\program_scope_schema.py", "formal\lean4\DraftQualityGate.lean", "formal\lean4\ExplorablePathAccuracyInvariants.lean")) {
        $reqRfcPath = Join-Path $dstRfcHuntDir $reqRfcFile
        if (-not (Test-Path $reqRfcPath)) {
            Write-Host "[ERROR] Required staged mcp\rfchunt artifact missing: $reqRfcPath" -ForegroundColor Red
            Exit 1
        }
    }
    Write-Host "[OK] Verified staged ProgramScopeSchema & Lean 4 gates in $dstRfcHuntDir" -ForegroundColor Green
} else {
    Write-Host "[WARN] Bundled mcp\rfchunt not found at $srcRfcHuntDir" -ForegroundColor Yellow
}

# 4.983 Apply RFCHunt MCP & HackerOne Interactive Computer Use IDE migration patches
Write-Host "[INFO] Applying RFCHunt MCP & HackerOne Interactive Computer Use IDE patches..." -ForegroundColor Yellow
$patchRfcHuntIdeScript = Join-Path $PSScriptRoot "patch_rfchunt_ide.py"
if (Test-Path $patchRfcHuntIdeScript) {
    python $patchRfcHuntIdeScript "$vsCodePackDir" --skip-installed
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] patch_rfchunt_ide script failed! Aborting MSI build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] Applied RFCHunt MCP & HackerOne Interactive IDE patches" -ForegroundColor Green
}

# 4.98 Ensure 100% parity and presence across all versioned runtime directories
Write-Host "[INFO] Synchronizing all configuration, settings, extensions, and ReST-RL to versioned runtime directories..." -ForegroundColor Yellow
$versionedDirs = @(Get-ChildItem $vsCodePackDir -Directory | Where-Object { $_.Name -match '^[0-9a-f]{7,40}$' })
foreach ($vDir in $versionedDirs) {
    $vAppDir = Join-Path $vDir.FullName "resources\app"
    $vCopilotDir = Join-Path $vAppDir "extensions\copilot"
    $vCopilotDistDir = Join-Path $vCopilotDir "dist"
    $vRestRlDir = Join-Path $vAppDir "rest_rl"
    $vOutVsDir = Join-Path $vAppDir "out\vs\workbench"
    
    # Ensure all target parent directories exist
    @($vAppDir, $vCopilotDir, $vCopilotDistDir, $vRestRlDir, $vOutVsDir) | ForEach-Object {
        if (-not (Test-Path $_)) { New-Item -ItemType Directory -Force -Path $_ | Out-Null }
    }
    
    # 1. Authoritative product.json
    $srcPj = Join-Path $vsCodePackDir "resources\app\product.json"
    if (Test-Path $srcPj) {
        Copy-Item -Path $srcPj -Destination (Join-Path $vAppDir "product.json") -Force
    } elseif (Test-Path $authoritativeProductJson) {
        Copy-Item -Path $authoritativeProductJson -Destination (Join-Path $vAppDir "product.json") -Force
    }
    
    # 2. product-default-settings.json
    $srcPds = Join-Path $vsCodePackDir "resources\app\product-default-settings.json"
    if (Test-Path $srcPds) {
        Copy-Item -Path $srcPds -Destination (Join-Path $vAppDir "product-default-settings.json") -Force
    } elseif ($defaultSettings) {
        $pdsPath = Join-Path $vAppDir "product-default-settings.json"
        [System.IO.File]::WriteAllText($pdsPath, ($defaultSettings | ConvertTo-Json -Depth 10), $utf8NoBom)
    }
    
    # 3. Copilot package.json
    $srcPkg = Join-Path $vsCodePackDir "resources\app\extensions\copilot\package.json"
    if (Test-Path $srcPkg) {
        Copy-Item -Path $srcPkg -Destination (Join-Path $vCopilotDir "package.json") -Force
    }
    # 3b. Copilot assets/prompts/skills/
    $srcCopilotSkills = Join-Path $vsCodePackDir "resources\app\extensions\copilot\assets\prompts\skills"
    if (Test-Path $srcCopilotSkills) {
        $vCopilotSkillsDir = Join-Path $vCopilotDir "assets\prompts\skills"
        if (-not (Test-Path $vCopilotSkillsDir)) {
            New-Item -ItemType Directory -Force -Path $vCopilotSkillsDir | Out-Null
        }
        Copy-Item -Path "$srcCopilotSkills\*" -Destination $vCopilotSkillsDir -Recurse -Force
        Write-Host "[OK] Synced copilot assets\prompts\skills to versioned dir: $vCopilotSkillsDir" -ForegroundColor Green
    }
    
    # 4. Copilot dist/{extension.js,test-extension.js,sanity-test-extension.js,rfchunt_ide_bridge.js,director_orchestrator.js,director_log_router.js,openfrognano_coding_loop.js}
    foreach ($bundleName in @('extension.js', 'test-extension.js', 'sanity-test-extension.js', 'rfchunt_ide_bridge.js', 'director_orchestrator.js', 'director_log_router.js', 'openfrognano_coding_loop.js')) {
        $srcExt = Join-Path $vsCodePackDir "resources\app\extensions\copilot\dist\$bundleName"
        if (Test-Path $srcExt) {
            $dstExt = Join-Path $vCopilotDistDir $bundleName
            for ($retry = 0; $retry -lt 5; $retry++) {
                try {
                    Copy-Item -Path $srcExt -Destination $dstExt -Force -ErrorAction Stop
                    break
                } catch {
                    Start-Sleep -Milliseconds 500
                }
            }
        }
    }
    
    # 5. Workbench main js & extensionHostProcess.js
    $srcWb = Join-Path $vsCodePackDir "resources\app\out\vs\workbench\workbench.desktop.main.js"
    if (Test-Path $srcWb) {
        $dstWb = Join-Path $vOutVsDir "workbench.desktop.main.js"
        for ($retry = 0; $retry -lt 5; $retry++) {
            try {
                Copy-Item -Path $srcWb -Destination $dstWb -Force -ErrorAction Stop
                break
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    }
    $srcExtHost = Join-Path $vsCodePackDir "resources\app\out\vs\workbench\api\node\extensionHostProcess.js"
    if (Test-Path $srcExtHost) {
        $vApiNodeDir = Join-Path $vOutVsDir "api\node"
        if (-not (Test-Path $vApiNodeDir)) { New-Item -ItemType Directory -Force -Path $vApiNodeDir | Out-Null }
        $dstExtHost = Join-Path $vApiNodeDir "extensionHostProcess.js"
        for ($retry = 0; $retry -lt 5; $retry++) {
            try {
                Copy-Item -Path $srcExtHost -Destination $dstExtHost -Force -ErrorAction Stop
                break
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    }
    
    # 5.1 Main entry point js (electron main process)
    $srcMain = Join-Path $vsCodePackDir "resources\app\out\main.js"
    if (Test-Path $srcMain) {
        $vOutMainDir = Join-Path $vAppDir "out"
        if (-not (Test-Path $vOutMainDir)) { New-Item -ItemType Directory -Path $vOutMainDir -Force | Out-Null }
        $dstMain = Join-Path $vOutMainDir "main.js"
        for ($retry = 0; $retry -lt 5; $retry++) {
            try {
                Copy-Item -Path $srcMain -Destination $dstMain -Force -ErrorAction Stop
                break
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    }

    # 5.2 Deploy authoritative NLS localization tables
    foreach ($nlsFile in @('nls.messages.js', 'nls.messages.json', 'nls.metadata.json', 'nls.keys.json')) {
        $srcNls = Join-Path $vsCodePackDir "resources\app\out\$nlsFile"
        $dstNls = Join-Path $vAppDir "out\$nlsFile"
        if (Test-Path $srcNls) {
            $vNlsDir = Split-Path $dstNls -Parent
            if (-not (Test-Path $vNlsDir)) { New-Item -ItemType Directory -Force -Path $vNlsDir | Out-Null }
            Copy-Item -Path $srcNls -Destination $dstNls -Force -ErrorAction Stop
            Write-Host "[OK] Deployed authoritative $nlsFile to versioned dir: $dstNls" -ForegroundColor Green
        }
    }
    
    # 6. ReST-RL subsystem
    $srcRestRl = Join-Path $vsCodePackDir "resources\app\rest_rl"
    if (Test-Path $srcRestRl) {
        Copy-Item -Path "$srcRestRl\*" -Destination $vRestRlDir -Recurse -Force
    }
    # 7. Bundled mcp\rfchunt runtime
    $srcBundledRfcHunt = Join-Path $vsCodePackDir "resources\app\mcp\rfchunt"
    if (Test-Path $srcBundledRfcHunt) {
        $vRfcHuntDir = Join-Path $vAppDir "mcp\rfchunt"
        New-Item -ItemType Directory -Force -Path $vRfcHuntDir | Out-Null
        $rcVLog = & robocopy $srcBundledRfcHunt $vRfcHuntDir /E /MIR /NFL /NDL /NJH /NJS /NC /NS /NP `
            /XD __pycache__ .venv venv *-venv .pytest* logs runs keys .git .lake .mypy_cache .ruff_cache `
                (Join-Path $srcBundledRfcHunt "bin") (Join-Path $srcBundledRfcHunt "rfcs") `
                (Join-Path $srcBundledRfcHunt "tools\bin") (Join-Path $srcBundledRfcHunt "tools\go") `
                (Join-Path $srcBundledRfcHunt "tools\cargo") (Join-Path $srcBundledRfcHunt "tools\npm") `
                (Join-Path $srcBundledRfcHunt "tools\zap") (Join-Path $srcBundledRfcHunt "tools\cyberstrike-ai") `
            /XF *.pyc *.pyo *.db *.db-* *.sqlite* .env .env.local *token*.json *.zip *.tar.gz *.tgz .autoprovision.lock caido-cli.exe 2>&1
        if ($LASTEXITCODE -ge 8) {
            Write-Host "[ERROR] Failed to sync mcp\rfchunt to $vRfcHuntDir (robocopy exit=$LASTEXITCODE): $rcVLog" -ForegroundColor Red
            Exit 1
        }
        # Re-stage compiled native Lean 4 LeanGate oracle into versioned runtime dir (robocopy /XD .lake omits .lake/build/bin)
        $srcVOracle = Join-Path $srcBundledRfcHunt "formal\lean4\.lake\build\bin\rfchunt-lean-oracle.exe"
        if (-not (Test-Path $srcVOracle)) {
            $srcVOracle = Join-Path $srcBundledRfcHunt "tools\bin\rfchunt-lean-oracle.exe"
        }
        if (Test-Path $srcVOracle) {
            $vLakeBinDir = Join-Path $vRfcHuntDir "formal\lean4\.lake\build\bin"
            New-Item -ItemType Directory -Force -Path $vLakeBinDir | Out-Null
            Copy-Item -Path $srcVOracle -Destination (Join-Path $vLakeBinDir "rfchunt-lean-oracle.exe") -Force
        }
        foreach ($reqVRfcFile in @("engine\program_scope_schema.py", "formal\lean4\DraftQualityGate.lean")) {
            $reqVRfcPath = Join-Path $vRfcHuntDir $reqVRfcFile
            if (-not (Test-Path $reqVRfcPath)) {
                Write-Host "[ERROR] Required versioned mcp\rfchunt artifact missing: $reqVRfcPath" -ForegroundColor Red
                Exit 1
            }
        }
    }
    # 8. Bridge CLI scripts
    $srcAppScripts = Join-Path $vsCodePackDir "resources\app\scripts\rfchunt_bridge_cli.py"
    if (Test-Path $srcAppScripts) {
        $vScriptsDir = Join-Path $vAppDir "scripts"
        if (-not (Test-Path $vScriptsDir)) { New-Item -ItemType Directory -Force -Path $vScriptsDir | Out-Null }
        Copy-Item -Path $srcAppScripts -Destination (Join-Path $vScriptsDir "rfchunt_bridge_cli.py") -Force
    }
    Write-Host "[OK] Fully synchronized versioned runtime directory: $($vDir.Name)" -ForegroundColor Green
}

# 4.99 Validate NLS index alignment across all packaging directories
Write-Host "[INFO] Validating NLS localization indices across all packaging directories..." -ForegroundColor Yellow
$nlsCheckPy = "
import sys, os, json
pack_dir = sys.argv[1]
expected = {5440:'&&Edit', 5441:'&&File', 5442:'&&Go', 5443:'&&Help', 5444:'&&Preferences', 5445:'&&Selection', 5446:'&&Terminal', 5447:'&&View', 5448:'Check for &&Updates...', 5449:'Checking for Updates...', 5450:'D&&ownload Update', 5451:'Downloading Update...', 5453:'Open Settings', 11486:'&&Run', 12864:'Explorer'}
dirs = [os.path.join(pack_dir, 'resources', 'app', 'out')]
for e in os.listdir(pack_dir):
    v = os.path.join(pack_dir, e, 'resources', 'app', 'out')
    if os.path.isdir(v): dirs.append(v)

for d in dirs:
    jp = os.path.join(d, 'nls.messages.json')
    if not os.path.isfile(jp):
        print(f'MISSING: {jp}', file=sys.stderr); sys.exit(1)
    with open(jp, 'r', encoding='utf-8') as f: arr = json.load(f)
    for idx, exp in expected.items():
        val = arr[idx] if idx < len(arr) else 'EOF'
        if val != exp:
            print(f'MISMATCH in {jp} at {idx}: expected {exp}, got {val}', file=sys.stderr)
            sys.exit(1)
print(f'Validated NLS indices across {len(dirs)} packaging directories: 100% aligned.')
"
python -c "$nlsCheckPy" "$vsCodePackDir"
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] NLS index alignment verification failed! Aborting MSI build." -ForegroundColor Red
    Exit 1
}
Write-Host "[OK] NLS index alignment verified successfully" -ForegroundColor Green



# 5. Clean untrusted signatures from VS Code native modules and sign ModelFusion binaries
Write-Host "[INFO] Cleaning untrusted signatures from official VS Code native modules/binaries..." -ForegroundColor Yellow
$cleanSigScript = Join-Path $PSScriptRoot "clean_untrusted_signatures.py"
if (Test-Path $cleanSigScript) {
    $localAppHugOS = Join-Path $env:LOCALAPPDATA "HugOS IDE"
    if (Test-Path $localAppHugOS) {
        python "$cleanSigScript" "$vsCodePackDir" "$localAppHugOS"
    } else {
        python "$cleanSigScript" "$vsCodePackDir"
    }
}

Write-Host "[INFO] Signing ModelFusion custom binaries (bin directory only)..." -ForegroundColor Yellow
# Only sign ModelFusion's own binaries inside bin/ (e.g., cli.exe, mcp-cli.exe, custom DLLs)
# IMPORTANT: Do NOT sign Electron binaries, native Node modules (.node), or official VS Code DLLs.
# - Signing official VS Code native modules (.node) with an untrusted self-signed certificate causes
#   Windows Defender / Smart App Control to flag untrusted code within Microsoft-signed HugOS.exe and block them (e.g. keymapping.node).
$filesToSign = Get-ChildItem -Path (Join-Path $vsCodePackDir "bin\*") -Include *.exe, *.dll -File -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty FullName

$count = 0
if ($filesToSign) {
    foreach ($file in $filesToSign) {
        $sig = Get-AuthenticodeSignature $file -ErrorAction SilentlyContinue
        if ($sig -and $sig.Status -eq 'Valid') {
            Write-Host "Skipping already signed: $file" -ForegroundColor Green
            continue
        }
        Write-Host "Signing ModelFusion binary: $file"
        if (Sign-FileWithCert $file) {
            $count++
        }
    }
}
Write-Host "[OK] Signed $count ModelFusion binaries inside bin/." -ForegroundColor Green

# Force garbage collection and allow file system handles to settle
[System.GC]::Collect()
[System.GC]::WaitForPendingFinalizers()
Start-Sleep -Seconds 3

# Kill any lingering wix or wixnative processes from previous runs, as well as HugOS and cliide to release locks
Stop-Process -Name wix, wixnative, HugOS, cliide -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\Temp\#cab*" -Force -Recurse -ErrorAction SilentlyContinue
Remove-Item "$env:TEMP\#cab*" -Force -Recurse -ErrorAction SilentlyContinue

# 6. Generate the WiX source manifest (.wxs)
Write-Host "[INFO] Generating WiX source manifest (.wxs)..." -ForegroundColor Yellow
$wxsPath = Join-Path $PSScriptRoot "HugOS.wxs"
$nodeExe = "D:\tools\nodejs\node.exe"
if (-not (Test-Path $nodeExe)) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { "node" }
}
& $nodeExe (Join-Path $PSScriptRoot "generate_wix.js") $vsCodePackDir $wxsPath
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] Failed to run generate_wix.js." -ForegroundColor Red
    Exit 1
}
Write-Host "[OK] WiX source generated at $wxsPath" -ForegroundColor Green

# 7. Compile the MSI using WiX Toolset
Write-Host "[INFO] Compiling MSI using WiX Toolset..." -ForegroundColor Yellow
$msiPath = Join-Path $PSScriptRoot "HugOS.msi"

# Allow file handles to settle before WiX packaging
[System.GC]::Collect()
[System.GC]::WaitForPendingFinalizers()
Start-Sleep -Seconds 3

Start-Service -Name msiserver -ErrorAction SilentlyContinue

# Resolve WiX toolset binary explicitly
$wixExe = "D:\tools\wix\PFiles64\WiX Toolset v5.0\bin\wix.exe"
if (-not (Test-Path $wixExe)) {
    $wixExe = "C:\Users\oyesanyf\wix_tools\PFiles64\WiX Toolset v5.0\bin\wix.exe"
}
if (-not (Test-Path $wixExe)) {
    $wixCmd = Get-Command wix -ErrorAction SilentlyContinue
    $wixExe = if ($wixCmd) { $wixCmd.Source } else { "wix" }
}
Write-Host "[INFO] Using WiX Toolset at: $wixExe" -ForegroundColor Yellow

# Keep msiserver active during WiX build
$comInstaller = $null
try {
    Start-Service -Name msiserver -ErrorAction SilentlyContinue
    $comInstaller = New-Object -ComObject WindowsInstaller.Installer
} catch {}

$wixOutLog = Join-Path $PSScriptRoot "wix_ide_stdout.log"
$wixErrLog = Join-Path $PSScriptRoot "wix_ide_stderr.log"
if (Test-Path $wixOutLog) { Remove-Item $wixOutLog -Force -ErrorAction SilentlyContinue }
if (Test-Path $wixErrLog) { Remove-Item $wixErrLog -Force -ErrorAction SilentlyContinue }

if (-not (Test-Path $msiPath) -or ((Get-Item $msiPath).LastWriteTime -lt (Get-Item $wxsPath).LastWriteTime)) {
    if (Test-Path $msiPath) {
        Remove-Item -Path $msiPath -Force -ErrorAction SilentlyContinue
    }
    $repoRoot = Split-Path $PSScriptRoot -Parent
    $safeScript = Join-Path $repoRoot "scripts\build_msi_safe.py"
    Write-Host "[INFO] Executing WiX build command via safe Python runner ($safeScript)..." -ForegroundColor Yellow
    python $safeScript ide
    $wixExit = $LASTEXITCODE
} else {
    Write-Host "[OK] Existing MSI installer is fresh and matches current WiX manifest." -ForegroundColor Green
    $wixExit = 0
}

# Release COM keepalive
$comInstaller = $null
[System.GC]::Collect()

if ((Test-Path $msiPath) -and (Get-Item $msiPath).Length -gt 10MB) {
    Write-Host "[OK] MSI built successfully at $msiPath ($([math]::Round((Get-Item $msiPath).Length / 1MB, 2)) MB)" -ForegroundColor Green
} elseif ($wixExit -ne 0 -or -not (Test-Path $msiPath)) {
    Write-Host "[ERROR] WiX build failed (Exit code: $wixExit)." -ForegroundColor Red
    if (Test-Path $wixErrLog) { Get-Content $wixErrLog | Write-Host -ForegroundColor Red }
    if (Test-Path $wixOutLog) { Get-Content $wixOutLog -Tail 50 | Write-Host -ForegroundColor Yellow }
    Exit 1
}

# 8. Sign the final MSI file
Write-Host "[INFO] Signing final MSI package..." -ForegroundColor Yellow
[System.GC]::Collect()
[System.GC]::WaitForPendingFinalizers()
Start-Sleep -Seconds 5
$signedMsi = Sign-FileWithCert $msiPath

if ($signedMsi) {
    Write-Host "[OK] Signed final MSI installer successfully!" -ForegroundColor Green
    Write-Host "[INFO] Verifying signature (warnings/errors are expected for self-signed certificates)..." -ForegroundColor Yellow
    if ($signtoolPath) {
        & $signtoolPath verify /pa $msiPath 2>&1 | Out-String | Write-Host
    } else {
        Get-AuthenticodeSignature $msiPath | Out-String | Write-Host
    }
} else {
    Write-Host "[WARN] Warning: HugOS.msi signing returned non-zero (signtool not present or non-fatal)" -ForegroundColor Yellow
}

# 9. Verify MSI Package Payload Integrity
Write-Host "[INFO] Verifying MSI payload contents and configuration presets..." -ForegroundColor Yellow
$verifyMsiScript = Join-Path $PSScriptRoot "verify_msi_contents.py"
if (Test-Path $verifyMsiScript) {
    python $verifyMsiScript "$msiPath"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] MSI payload verification failed! Aborting build." -ForegroundColor Red
        Exit 1
    }
    Write-Host "[OK] MSI payload verified 100% compliant and intact" -ForegroundColor Green
}

# 10. Microsoft Security Intelligence (WDSI) Sample Submission for SmartScreen Whitelisting
Write-Host "[INFO] Submitting HugOS.msi to Microsoft Security Intelligence (WDSI)..." -ForegroundColor Yellow
$repoRoot = Split-Path $PSScriptRoot -Parent
$wdsiScript = Join-Path $repoRoot "scripts\submit_to_wdsi.py"
if (Test-Path $wdsiScript) {
    python $wdsiScript --file "$msiPath" --product "HugOS IDE" --no-launch
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[OK] Microsoft WDSI submission processing complete." -ForegroundColor Green
    } else {
        Write-Host "[WARN] Microsoft WDSI submission returned non-zero (non-fatal)." -ForegroundColor Yellow
    }
}

# 11. Ensure ModelFusion Master Server daemon is online on port 5000
Write-Host "[INFO] Verifying ModelFusion Master Server daemon on port 5000..." -ForegroundColor Cyan
$serverRunning = $false
for ($i = 0; $i -lt 10; $i++) {
    try {
        $h = Invoke-WebRequest -Uri "http://127.0.0.1:5000/health" -UseBasicParsing -TimeoutSec 1 -ErrorAction SilentlyContinue
        if ($h -and $h.StatusCode -eq 200) { $serverRunning = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
}
if (-not $serverRunning) {
    Write-Host "[INFO] Re-starting ModelFusion Master Server daemon on port 5000..." -ForegroundColor Yellow
    $cliPath = Join-Path $repoRoot "target\release\cliide.exe"
    if (-not (Test-Path $cliPath)) {
        $cliPath = Join-Path $PSScriptRoot "bin\cliide.exe"
    }
    if (-not (Test-Path $cliPath)) {
        $cliPath = Join-Path $repoRoot "target\release\cli.exe"
    }
    if (Test-Path $cliPath) {
        $sigCli = Get-AuthenticodeSignature $cliPath -ErrorAction SilentlyContinue
        if (-not ($sigCli -and $sigCli.Status -eq 'Valid')) {
            Sign-FileWithCert $cliPath
        }
        $cliDir = Split-Path -Parent $cliPath
        Start-Process -FilePath $cliPath -ArgumentList "--server", "--port", "5000" -WorkingDirectory $cliDir -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\modelfusion_server_out.log" -RedirectStandardError "$env:TEMP\modelfusion_server_err.log"
        for ($i = 0; $i -lt 10; $i++) {
            try {
                $h = Invoke-WebRequest -Uri "http://127.0.0.1:5000/health" -UseBasicParsing -TimeoutSec 1 -ErrorAction SilentlyContinue
                if ($h -and $h.StatusCode -eq 200) { $serverRunning = $true; break }
            } catch {}
            Start-Sleep -Seconds 1
        }
    }
}

Write-Host "[SUCCESS] Process complete. MSI installer generated at: $msiPath" -ForegroundColor Green
Exit 0
