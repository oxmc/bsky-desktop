const builder = require('electron-builder');
const { execSync } = require('child_process');
const process = require('process');
const path = require('path');
const fs = require('fs');

const { Platform, Arch } = builder;

const hostPlatform = process.platform === 'win32' ? 'win' :
    process.platform === 'darwin' ? 'mac' :
        process.platform === 'linux' ? 'linux' : null;

// electron-builder doesn't list zip artifacts in latest-*.yml; add them so portable zip
// installs (src/app/module/updater/zipUpdater.js) can find and verify their update.
function addZipsToUpdateInfo(artifacts) {
    const yaml = require('js-yaml');
    const crypto = require('crypto');
    const zips = artifacts.filter((file) => file.endsWith('.zip'));

    for (const zip of zips) {
        const dir = path.dirname(zip);
        const zipArch = (zip.match(/-(x64|arm64|armv7l|ia32|universal)\.zip$/) || [])[1];
        const zipPlatform = (zip.match(/-(linux|win|mac)-[^-]+\.zip$/) || [])[1];
        const ymlName = {
            linux: `latest-linux${zipArch && zipArch !== 'x64' ? `-${zipArch}` : ''}.yml`,
            mac: 'latest-mac.yml',
            win: 'latest.yml',
        }[zipPlatform];
        const ymlPath = ymlName && path.join(dir, ymlName);
        if (!ymlPath || !fs.existsSync(ymlPath)) continue;

        const info = yaml.load(fs.readFileSync(ymlPath, 'utf8'));
        const url = path.basename(zip);
        info.files = (info.files || []).filter((f) => f.url !== url);
        info.files.push({
            url,
            sha512: crypto.createHash('sha512').update(fs.readFileSync(zip)).digest('base64'),
            size: fs.statSync(zip).size,
        });
        fs.writeFileSync(ymlPath, yaml.dump(info, { lineWidth: -1 }));
        console.log(`Added ${url} to ${ymlName}`);
    }
}

// Native addons that publish prebuilt binaries (node-pre-gyp's "binary" field in package.json)
const prebuiltAddons = ['@oxmc/node-gpuinfo', '@oxmc/node-smbios'];

// Downloads (once, then cached) an addon's prebuilt binary and returns the .node file
async function prebuiltBinary(pkg, napi, platform, arch) {
    const fill = (text) => text.replace(/\{module_name\}/g, pkg.binary.module_name).replace(/\{version\}/g, pkg.version)
        .replace(/\{napi_build_version\}/g, napi).replace(/\{platform\}/g, platform).replace(/\{arch\}/g, arch);
    const tarName = fill(pkg.binary.package_name);
    const cacheDir = path.join(require('os').tmpdir(), 'electron-build-cache');
    const tarPath = path.join(cacheDir, tarName);
    if (!fs.existsSync(tarPath)) {
        const url = `${pkg.binary.host}${fill(pkg.binary.remote_path || 'v{version}')}/${tarName}`;
        const res = await fetch(url);
        if (!res.ok) return null;
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(tarPath, Buffer.from(await res.arrayBuffer()));
    }
    const extractDir = path.join(cacheDir, tarName.replace(/\.tar\.gz$/, ''));
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    execSync(`tar -xzf "${tarPath}" -C "${extractDir}"`, { stdio: 'inherit' });
    const found = fs.readdirSync(extractDir, { recursive: true }).find((file) => file.endsWith('.node'));
    return found ? path.join(extractDir, found) : null;
}

// npm installs native addons for the machine running the build, so a cross-platform build
// (Windows or macOS built on Linux) would ship Linux binaries. Swap in the right ones.
// The x64 and arm64 halves of a universal build must hold the same files, so addons with
// one folder per platform get both Mac binaries in each half (and x64ArchFiles in
// build-config.json lets the merge keep them as they are).
async function fixNativeAddons(context) {
    const targetPlatform = context.electronPlatformName === 'mas' ? 'darwin' : context.electronPlatformName;
    const targetArch = Arch[context.arch];
    if (targetArch === 'universal') return; // merged from the two halves, already fixed
    const universalHalf = arch === 'universal';
    if (targetPlatform === process.platform && targetArch === process.arch && !universalHalf) return;

    const modules = path.join(context.packager.getResourcesDir(context.appOutDir), 'app.asar.unpacked', 'node_modules');
    for (const name of prebuiltAddons) {
        const dir = path.join(modules, ...name.split('/'));
        if (!fs.existsSync(dir)) continue;
        const pkg = require(path.join(__dirname, '..', 'node_modules', ...name.split('/'), 'package.json'));
        const napi = pkg.binary.napi_versions[pkg.binary.napi_versions.length - 1];
        const perPlatform = pkg.binary.module_path.includes('{platform}');
        const builds = perPlatform && universalHalf ? [['darwin', 'x64'], ['darwin', 'arm64']] : [[targetPlatform, targetArch]];

        // Remove what npm installed (and its build leftovers), then put in the right binaries
        const binaryRoot = path.join(dir, pkg.binary.module_path.replace(/^\.\//, '').split('/')[0]);
        fs.rmSync(binaryRoot, { recursive: true, force: true });
        fs.rmSync(path.join(dir, 'build'), { recursive: true, force: true });
        for (const entry of fs.readdirSync(dir)) {
            if (entry.startsWith('build-tmp-')) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
        }
        for (const [platform, buildArch] of builds) {
            const binary = await prebuiltBinary(pkg, napi, platform, buildArch);
            if (!binary) {
                console.warn(`No prebuilt ${name} for ${platform}-${buildArch}, leaving it out`);
                continue;
            }
            const modulePath = pkg.binary.module_path.replace(/\{napi_build_version\}/g, napi)
                .replace(/\{platform\}/g, platform).replace(/\{arch\}/g, buildArch);
            const destDir = path.join(dir, modulePath);
            fs.mkdirSync(destDir, { recursive: true });
            fs.copyFileSync(binary, path.join(destDir, `${pkg.binary.module_name}.node`));
            console.log(`Installed ${name} for ${platform}-${buildArch}`);
        }
    }
}

// Parse command-line arguments
const supportedPlatforms = ['win', 'mac', 'linux'];
const supportedArchitectures = ['x64', 'armv7l', 'arm64', 'ia32', 'universal'];
const args = process.argv.slice(2);
const carch = args.includes('--arch') ? args[args.indexOf('--arch') + 1] : null;
const cplatform = args.includes('--platform') ? args[args.indexOf('--platform') + 1] : null;
const pack = args.includes('--pack');
const nobc = args.includes('--no-bc');

// --external-mac [host]: build the macOS app on a Mac over SSH (universal builds, the DMG
// and latest-mac.yml need macOS tools), then copy the results into this machine's dist folder.
// Between packing and packaging, the app comes back here to be Apple-signed and notarized
// with the MDM's Developer ID certificate (build/mac-sign.js), so the keys stay on this host.
// --no-apple-sign skips that step, --no-notarize signs without notarizing.
if (args.includes('--external-mac')) {
    buildOnExternalMac().then(() => process.exit(0), (err) => {
        console.error(`External macOS build failed: ${err.message}`);
        process.exit(1);
    });
    return; // the rest of this file is the local build
}

async function buildOnExternalMac() {
    const { execFileSync } = require('child_process');
    const flagIndex = args.indexOf('--external-mac');
    const hostArg = args[flagIndex + 1] && !args[flagIndex + 1].startsWith('--') ? args[flagIndex + 1] : null;
    const host = hostArg || process.env.MAC_BUILD_HOST || 'mac-mini-01.local';
    const remoteDir = process.env.MAC_BUILD_DIR || `builds/${require('../package.json').name}`;
    const root = path.join(__dirname, '..');
    const version = require('../package.json').version;
    const appleSign = !args.includes('--no-apple-sign');
    const notarize = !args.includes('--no-notarize');

    // Everything else is passed on, with the platform forced to mac (universal by default)
    const localOnly = ['--external-mac', '--no-apple-sign', '--no-notarize'];
    const passArgs = args.filter((arg, i) => !localOnly.includes(arg) && !(hostArg && i === flagIndex + 1));
    const platformIndex = passArgs.indexOf('--platform');
    if (platformIndex !== -1) passArgs.splice(platformIndex, 2);
    if (!passArgs.includes('--arch')) passArgs.push('--arch', 'universal');
    passArgs.unshift('--platform', 'mac');
    const macArch = passArgs[passArgs.indexOf('--arch') + 1];
    const remoteApp = `dist/${macArch === 'x64' ? 'mac' : `mac-${macArch}`}/${require('./build-config.json').productName}.app`;

    const run = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { stdio: 'inherit' });
    const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    // Node comes from nvm on the Mac, which only a login shell sets up
    const onMac = (...commands) => run('ssh', ['-t', host, `bash -lc ${quote([
        'export NVM_DIR="$HOME/.nvm"',
        '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"',
        `cd ${quote(remoteDir)}`,
        ...commands,
    ].join(' && '))}`]);
    const buildCommand = (extra) => `node build/build-app.js ${[...passArgs, ...extra].map(quote).join(' ')}`;

    console.log(`Copying the project to ${host}:${remoteDir}`);
    run('ssh', [host, `mkdir -p ${quote(remoteDir)}`]);
    run('rsync', ['-az', '--delete',
        '--exclude=/.git', '--exclude=/node_modules', '--exclude=/dist', '--exclude=/claude-session',
        '--filter=:- .gitignore',
        `${root}/`, `${host}:${remoteDir}/`]);

    if (!appleSign) {
        console.log(`Building on ${host} (not Apple-signed)`);
        onMac('npm ci --no-audit --no-fund', 'rm -rf dist', buildCommand([]));
    } else {
        console.log(`Packing on ${host}`);
        onMac('npm ci --no-audit --no-fund', 'rm -rf dist', buildCommand(['--pack']));

        // rsync -a keeps the framework symlinks that the signature covers
        const work = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mac-build-'));
        try {
            run('rsync', ['-a', `${host}:${remoteDir}/${remoteApp}`, `${work}/`]);
            await require('./mac-sign').signApp(path.join(work, path.basename(remoteApp)), { notarize });
            run('rsync', ['-a', '--delete', `${work}/${path.basename(remoteApp)}/`, `${host}:${remoteDir}/${remoteApp}/`]);
        } finally {
            fs.rmSync(work, { recursive: true, force: true });
        }

        console.log(`Packaging the signed app on ${host}`);
        onMac(`codesign --verify --deep --strict ${quote(remoteApp)}`,
            ...(notarize ? [`spctl --assess --type execute -vv ${quote(remoteApp)}`] : []),
            buildCommand(['--prepackaged', remoteApp]));
    }

    const dist = path.join(root, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    run('rsync', ['-a',
        '--include=latest-mac.yml', `--include=*-${version}-mac-*`, '--exclude=*',
        `${host}:${remoteDir}/dist/`, `${dist}/`]);
    console.log(`Copied the macOS build from ${host} into ${dist}`);
}

// Determine platform
let platform;
if (!cplatform) {
    platform = process.platform === 'win32' ? 'win' :
        process.platform === 'darwin' ? 'mac' :
            process.platform === 'linux' ? 'linux' : null;
} else if (!supportedPlatforms.includes(cplatform)) {
    console.error(`Invalid platform specified. Supported platforms: ${supportedPlatforms.join(', ')}`);
    process.exit(1);
} else {
    platform = cplatform;
}

// Determine architecture
let arch = carch || (process.arch === 'arm' ? 'armv7l' : process.arch);
if (!supportedArchitectures.includes(arch)) {
    console.error(`Invalid architecture specified. Supported architectures: ${supportedArchitectures.join(', ')}`);
    process.exit(1);
}

if (arch === 'universal' && platform !== 'mac') {
    console.error(`'universal' architecture is only supported on macOS platform.`);
    process.exit(1);
}

// Map platform and architecture to electron-builder enums
const platformEnum = {
    win: Platform.WINDOWS,
    mac: Platform.MAC,
    linux: Platform.LINUX
}[platform];

const archEnum = {
    x64: Arch.x64,
    armv7l: Arch.armv7l,
    arm64: Arch.arm64,
    ia32: Arch.ia32,
    universal: Arch.universal
}[arch];

// Additional build arguments: (starting with --eb-)
const buildArgs = args.filter((arg) => arg.startsWith('--eb-'));

// If additional args are present, add them to the buildArgs array
if (buildArgs.length > 0) {
    console.log('Additional build arguments:', buildArgs);
}

// --prepackaged <path to .app>: package an app that is already packed (and signed)
const prepackaged = args.includes('--prepackaged') ? args[args.indexOf('--prepackaged') + 1] : null;

// Default build configuration (used when --no-bc is passed)
const defaultBuildConfig = {
    "appId": "com.oxmc.bskyDesktop",
    "productName": "bskyDesktop",
    "asarUnpack": [
        "./node_modules/node-notifier/**/*"
    ],
    "win": {
        "icon": "src/ui/images/logo.ico",
    },
    "mac": {
        "icon": "src/ui/images/mac.icns",
    },
    "linux": {
        "icon": "src/ui/images/icons",
    },
};

// Read build-config.json if it exists and --no-bc is not present
const buildConfigPath = path.join(__dirname, 'build-config.json');
let buildConfig = defaultBuildConfig;
if (!nobc) {
    if (!fs.existsSync(buildConfigPath)) {
        console.error('build-config.json not found');
        process.exit(1);
    }
    try {
        buildConfig = require(buildConfigPath);
    } catch (err) {
        console.error(`Failed to read build-config.json: ${err.message}`);
        process.exit(1);
    }
}

// Generate artifact name
const packageJson = require('../package.json');
const artifactName = `${buildConfig.productName}-${packageJson.version}-${platform}-${arch}.\${ext}`;

// Electron Builder configuration
/**
 * @type {import('electron-builder').Configuration}
 */
const options = {
    artifactName,
    npmRebuild: platform === hostPlatform && arch === (process.arch === 'arm' ? 'armv7l' : process.arch),
    nsis: {
        deleteAppDataOnUninstall: true,
        oneClick: true,
        perMachine: false
    },
    /*dmg: {
        contents: [
            { type: 'file', x: 255, y: 85 },
            { type: 'link', path: '/Applications', x: 253, y: 325 }
        ]
    },*/
    afterPack: async (context) => {
        await fixNativeAddons(context);
    },
    ...buildConfig
};

// Merging the x64 and arm64 apps into a universal one needs lipo, which only macOS has
if (arch === 'universal' && hostPlatform !== 'mac') {
    console.error(`A universal macOS build needs a Mac (lipo). Use --external-mac [host], or --arch x64 or arm64.`);
    process.exit(1);
}

// --pack makes only the app folder (electron-builder's dir target), no installers
const targets = platformEnum.createTarget(pack ? 'dir' : null, archEnum);

// Build process
builder.build({
    targets,
    prepackaged,
    config: options
}).then(result => {
    console.log("Build completed:", JSON.stringify(result, null, 2));
    addZipsToUpdateInfo(result);
}).catch(error => {
    console.error("Build failed:", error);
    // exitCode alone gets reset to 0 somewhere in electron-builder's cleanup
    process.exit(1);
});