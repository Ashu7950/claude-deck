// Build the Windows targets like CI ('electron-builder --win --publish never'), but
// write the NSIS uninstaller with electron-builder's own pure-JS UninstallerReader
// (its macOS path) instead of running the installer under Wine.
const ST = process.argv[2];
const mv = require(ST + '/node_modules/app-builder-lib/out/util/macosVersion.js');
mv.isMacOsCatalina = () => true;
const { build, Platform } = require(ST + '/node_modules/electron-builder');
build({ projectDir: ST, targets: Platform.WINDOWS.createTarget(), publish: 'never',
  // CI detects the GitHub repo from git and writes resources/app-update.yml; same here (nothing is uploaded).
  config: { publish: { provider: 'github', owner: 'Ashu7950', repo: 'session-lookout' } } })
  .then((files) => { console.log('BUILT\n' + files.join('\n')); })
  .catch((e) => { console.error('FAILED', e); process.exit(1); });
