// Apple code signing and notarization for the macOS app, run on this machine (not the Mac)
// with the MDM server's Developer ID certificate and rcodesign, so the signing keys never
// leave the MDM host. Anything else that changes the app's binaries (VMP signing, for one)
// has to happen before this.
//
//   node build/mac-sign.js path/to/MyApp.app [--no-notarize]
//
// MDM_DIR points at the MDM checkout (default ~/Documents/projects/github/mdm).
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mdmDir = process.env.MDM_DIR || path.join(os.homedir(), 'Documents', 'projects', 'github', 'mdm');

function mdmModules() {
    const util = path.join(mdmDir, 'server', 'util');
    if (!fs.existsSync(path.join(util, 'machoSign.js'))) {
        throw new Error(`MDM not found at ${mdmDir} (set MDM_DIR)`);
    }
    return { certs: require(path.join(util, 'appleCerts')), macho: require(path.join(util, 'machoSign')) };
}

async function signApp(appPath, { notarize = true } = {}) {
    const { certs, macho } = mdmModules();
    await macho.ensureInstalled();

    const identity = macho.listSigningIdentities().find((c) => c.type === 'DEVELOPER_ID_APPLICATION' && !c.expired);
    if (!identity) throw new Error('No usable Developer ID Application certificate on the MDM server');
    const material = certs.signingMaterial(identity.id);
    const team = material.cert.subject.getField('OU')?.value;

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-sign-'));
    try {
        // Leaf certificate only: with the chain in the p12, rcodesign can pair the key with
        // the intermediate and produce a signature macOS rejects (see the MDM's code-signing doc)
        const password = crypto.randomBytes(12).toString('hex');
        const p12 = path.join(work, 'identity.p12');
        fs.writeFileSync(p12, certs.buildP12(identity.id, password, { includeChain: false }), { mode: 0o600 });

        // The app gets the full entitlements; Electron's helper apps get the inherit set
        const entitlements = path.join(__dirname, 'entitlements.mac.plist');
        const inherit = path.join(__dirname, 'entitlements.mac.inherit.plist');
        const frameworks = path.join(appPath, 'Contents', 'Frameworks');
        const helpers = fs.readdirSync(frameworks).filter((name) => name.endsWith('.app'));

        // (scoped to the main executable: rcodesign's `main:` scope did not reach it)
        const mainExecutable = `Contents/MacOS/${path.basename(appPath, '.app')}`;
        const args = ['sign', '--p12-file', p12, '--p12-password', password,
            '--for-notarization', '--code-signature-flags', 'runtime', '-e', `${mainExecutable}:${entitlements}`];
        if (team) args.push('--team-name', team);
        for (const helper of helpers) args.push('-e', `Contents/Frameworks/${helper}:${inherit}`);
        args.push(appPath);

        console.log(`Signing ${path.basename(appPath)} as "${material.cert.subject.getField('CN')?.value}"`);
        execFileSync(macho.binaryPath(), args, { stdio: ['ignore', 'ignore', 'inherit'] });
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }

    if (!notarize) return;
    console.log('Notarizing (this waits for Apple)');
    const result = await macho.notarize({ file: appPath, staple: true });
    console.log(result.output.split('\n').filter((line) => /accepted|status|staple/i.test(line)).join('\n'));
}

module.exports = { signApp };

if (require.main === module) {
    const appPath = process.argv[2];
    if (!appPath || !appPath.endsWith('.app')) {
        console.error('usage: node build/mac-sign.js path/to/MyApp.app [--no-notarize]');
        process.exit(1);
    }
    signApp(path.resolve(appPath), { notarize: !process.argv.includes('--no-notarize') })
        .catch((err) => { console.error(err.message); process.exit(1); });
}
