const fs = require('fs');
const path = require('path');

function generateWix(srcDir, outputFile) {
    let dirIdCounter = 1;
    let fileIdCounter = 1;
    let componentIdCounter = 1;

    function escapeXml(unsafe) {
        return unsafe.replace(/[<>&'"]/g, (c) => {
            switch (c) {
                case '<': return '&lt;';
                case '>': return '&gt;';
                case '&': return '&amp;';
                case '\'': return '&apos;';
                case '"': return '&quot;';
            }
        });
    }

    const directories = [];
    const components = [];

    const resolvedSrcDir = path.resolve(srcDir);
    const rootResourcesAppDir = path.join(resolvedSrcDir, 'resources', 'app');

    // Detect complete versioned commit runtime directory (e.g., 7e7950df89 with icudtl.dat and resources/app)
    let versionedRuntimeDir = null;
    try {
        const topEntries = fs.readdirSync(resolvedSrcDir);
        // Prefer 7e7950df89 if present, otherwise any matching commit hash directory
        const orderedEntries = topEntries.sort((a, b) => {
            if (a.toLowerCase() === '7e7950df89') return -1;
            if (b.toLowerCase() === '7e7950df89') return 1;
            return a.localeCompare(b);
        });
        for (const entry of orderedEntries) {
            if (/^[0-9a-f]{8,40}$/i.test(entry)) {
                const candidate = path.join(resolvedSrcDir, entry);
                if (fs.statSync(candidate).isDirectory() &&
                    fs.existsSync(path.join(candidate, 'icudtl.dat')) &&
                    fs.existsSync(path.join(candidate, 'resources', 'app'))) {
                    versionedRuntimeDir = candidate;
                    break;
                }
            }
        }
    } catch (e) {}

    const duplicateRootRuntimeFiles = new Set([
        'icudtl.dat',
        'v8_context_snapshot.bin',
        'snapshot_blob.bin',
        'resources.pak',
        'chrome_100_percent.pak',
        'chrome_200_percent.pak',
        'd3dcompiler_47.dll',
        'dxcompiler.dll',
        'dxil.dll',
        'ffmpeg.dll',
        'libegl.dll',
        'libglesv2.dll',
        'vk_swiftshader.dll',
        'vk_swiftshader_icd.json',
        'vulkan-1.dll',
        'licenses.chromium.html',
    ]);

    function walk(currentPath, parentDirId) {
        const resolvedCurrent = path.resolve(currentPath);
        const isRoot = resolvedCurrent === resolvedSrcDir;
        const isRootResourcesApp = resolvedCurrent === rootResourcesAppDir;
        const items = fs.readdirSync(currentPath);
        for (const item of items) {
            const itemPath = path.join(currentPath, item);
            const stat = fs.statSync(itemPath);
            const itemLower = item.toLowerCase();

            if (stat.isDirectory()) {
                // Exclude large model caches, duplicate database directories, test runs, and caches
                // Note: versioned commit runtime dirs (e.g. 7e7950df89) MUST be included so HugOS.exe can load ICU/V8/resources.
                if (itemLower === 'ov_models' ||
                    itemLower === '.git' ||
                    itemLower === '__pycache__' ||
                    itemLower === '.pytest_cache' ||
                    (itemLower === 'db' && path.basename(currentPath).toLowerCase() === 'bin')) {
                    continue;
                }
                if (versionedRuntimeDir) {
                    if (isRoot && itemLower === 'locales' && fs.existsSync(path.join(versionedRuntimeDir, 'locales'))) {
                        continue;
                    }
                    if (isRootResourcesApp &&
                        (itemLower === 'extensions' || itemLower === 'node_modules' || itemLower === 'out' || itemLower === 'mcp' || itemLower === 'rest_rl') &&
                        fs.existsSync(path.join(versionedRuntimeDir, 'resources', 'app', item))) {
                        continue;
                    }
                }
                const dirId = `dir_${dirIdCounter++}`;
                directories.push({
                    id: dirId,
                    name: item,
                    parentId: parentDirId
                });
                walk(itemPath, dirId);
            } else {
                // Skip source maps (.map files), pyc files, backup files, and duplicate (N).exe binaries
                if (item.endsWith('.map') || item.endsWith('.pyc') || item.endsWith('.old') || item.endsWith('.bak') || /\(\d+\)\.exe$/i.test(item)) {
                    continue;
                }
                if (versionedRuntimeDir && isRoot && duplicateRootRuntimeFiles.has(itemLower)) {
                    const verFilePath = path.join(versionedRuntimeDir, item);
                    if (fs.existsSync(verFilePath)) {
                        try {
                            const verStat = fs.statSync(verFilePath);
                            if (verStat.isFile() && verStat.size === stat.size &&
                                fs.readFileSync(itemPath).equals(fs.readFileSync(verFilePath))) {
                                continue;
                            }
                        } catch (e) {}
                    }
                }
                const relSource = path.relative(path.dirname(outputFile), itemPath);
                components.push({
                    id: `cmp_${componentIdCounter++}`,
                    fileId: `fil_${fileIdCounter++}`,
                    source: relSource,
                    directoryId: parentDirId
                });
            }
        }
    }

    // Start walking the source directory. Root is 'INSTALLFOLDER'
    walk(srcDir, 'INSTALLFOLDER');

    // Build the directory tree
    const dirMap = { 'INSTALLFOLDER': { id: 'INSTALLFOLDER', children: [] } };
    for (const dir of directories) {
        dirMap[dir.id] = { id: dir.id, name: dir.name, children: [] };
    }
    for (const dir of directories) {
        dirMap[dir.parentId].children.push(dirMap[dir.id]);
    }

    function renderDirTree(node, indent) {
        let xml = '';
        for (const child of node.children) {
            xml += `${indent}<Directory Id="${child.id}" Name="${escapeXml(child.name)}">\n`;
            xml += renderDirTree(child, indent + '  ');
            xml += `${indent}</Directory>\n`;
        }
        return xml;
    }

    const directoryTreeXml = renderDirTree(dirMap['INSTALLFOLDER'], '        ');

    // Render components — EVERY component must have explicit Directory
    let componentsXml = '    <ComponentGroup Id="AppFilesComponents">\n';
    for (const cmp of components) {
        const dirAttr = ` Directory="${cmp.directoryId}"`;
        componentsXml += `      <Component Id="${cmp.id}" Guid="*"${dirAttr}>\n`;
        componentsXml += `        <File Id="${cmp.fileId}" Source="${escapeXml(cmp.source)}" KeyPath="yes" />\n`;
        componentsXml += `      </Component>\n`;
    }
    componentsXml += '    </ComponentGroup>';

    const buildNumPath = path.join(__dirname, 'build_number.txt');
    let buildNumber = 0;
    try {
        buildNumber = parseInt(fs.readFileSync(buildNumPath, 'utf-8').trim(), 10);
    } catch (e) {}
    if (isNaN(buildNumber) || !buildNumber) { buildNumber = 1; }
    buildNumber++;
    fs.writeFileSync(buildNumPath, buildNumber.toString(), 'utf-8');

    let browserBuild = 127;
    try {
        const bPath = path.join(path.dirname(__dirname), 'browser', 'build_number.txt');
        if (fs.existsSync(bPath)) {
            const bVal = parseInt(fs.readFileSync(bPath, 'utf-8').trim(), 10);
            if (!isNaN(bVal) && bVal > 0) { browserBuild = bVal; }
        }
    } catch (e) {}
    const version = `1.${browserBuild}.${buildNumber}`;
    const iconPath = path.join(__dirname, 'hugos.ico');

    const wxsContent = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="HugOS IDE" Manufacturer="HugOS Team" Version="${version}" UpgradeCode="d77b7e06-80ba-4137-bcf4-654b95ccebc5" Scope="perUser">
    <MajorUpgrade DowngradeErrorMessage="A newer version of [ProductName] is already installed." Schedule="afterInstallInitialize" AllowSameVersionUpgrades="yes" />

    <MediaTemplate EmbedCab="yes" MaximumUncompressedMediaSize="1200" />

    <Icon Id="HugOSIcon.ico" SourceFile="${escapeXml(iconPath)}" />
    <Property Id="ARPPRODUCTICON" Value="HugOSIcon.ico" />
    <Property Id="ARPHELPLINK" Value="https://github.com/oyesanyf/ModelFusion" />
    <Property Id="ARPURLINFOABOUT" Value="https://github.com/oyesanyf/ModelFusion" />

    <StandardDirectory Id="LocalAppDataFolder">
      <Directory Id="INSTALLFOLDER" Name="HugOS IDE">
${directoryTreeXml}
      </Directory>
    </StandardDirectory>

    <StandardDirectory Id="ProgramMenuFolder">
      <Directory Id="ApplicationProgramsFolder" Name="HugOS IDE" />
    </StandardDirectory>
    <StandardDirectory Id="DesktopFolder">
      <Component Id="ApplicationShortcutDesktop" Guid="*">
        <Shortcut Id="ApplicationDesktopShortcut" Name="HugOS IDE" Target="[INSTALLFOLDER]HugOS.exe" WorkingDirectory="INSTALLFOLDER" Icon="HugOSIcon.ico">
          <ShortcutProperty Key="System.AppUserModel.ID" Value="HugOS.HugOS" />
        </Shortcut>
        <RegistryValue Root="HKCU" Key="Software\\HugOSTeam\\HugOSIDE" Name="desktop_shortcut" Type="integer" Value="1" KeyPath="yes" />
      </Component>
    </StandardDirectory>

    <DirectoryRef Id="ApplicationProgramsFolder">
      <Component Id="ApplicationShortcut" Guid="*">
        <Shortcut Id="ApplicationStartMenuShortcut" Name="HugOS IDE" Target="[INSTALLFOLDER]HugOS.exe" Directory="ApplicationProgramsFolder" WorkingDirectory="INSTALLFOLDER" Icon="HugOSIcon.ico">
          <ShortcutProperty Key="System.AppUserModel.ID" Value="HugOS.HugOS" />
        </Shortcut>
        <RemoveFolder Id="CleanUpShortcuts" On="uninstall" />
        <RegistryValue Root="HKCU" Key="Software\\HugOSTeam\\HugOSIDE" Name="installed" Type="integer" Value="1" KeyPath="yes" />
      </Component>
    </DirectoryRef>

    <Feature Id="Main">
      <ComponentGroupRef Id="AppFilesComponents" />
      <ComponentRef Id="ApplicationShortcut" />
      <ComponentRef Id="ApplicationShortcutDesktop" />
    </Feature>

${componentsXml}
  </Package>
</Wix>
`;

    let written = false;
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            fs.writeFileSync(outputFile, wxsContent, 'utf8');
            written = true;
            break;
        } catch (err) {
            if (attempt === 4) {
                console.error(`Error writing WiX manifest to ${outputFile}:`, err);
                throw err;
            }
            const delay = 500 * (attempt + 1);
            const start = Date.now();
            while (Date.now() - start < delay) {}
        }
    }
    console.log(`Successfully generated WiX source at ${outputFile}`);
}

const args = process.argv.slice(2);
if (args.length < 2) {
    console.error('Usage: node generate_wix.js <src_dir> <output_file>');
    process.exit(1);
}

generateWix(args[0], args[1]);
