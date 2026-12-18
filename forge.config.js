const { execFileSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

// macOS signing. With a Developer ID certificate in the keychain, set APPLE_SIGNING_IDENTITY
// (for example "Developer ID Application: Name (TEAMID)") to sign the app. Also set APPLE_ID,
// APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID to notarize it, so it opens without warnings.
// Without an identity, the app gets an ad-hoc signature after packaging. Packaging edits the
// bundle and breaks Electron's original signature, which macOS reports as "damaged" on download.
const { APPLE_SIGNING_IDENTITY, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID } = process.env;
const notarize = APPLE_ID && APPLE_APP_SPECIFIC_PASSWORD && APPLE_TEAM_ID;
if (notarize && !APPLE_SIGNING_IDENTITY) throw new Error('Set APPLE_SIGNING_IDENTITY to notarize the macOS app.');

module.exports = {
  outDir: process.env.GIT_TITAN_BUILD_DIR || 'out',
  packagerConfig: {
    asar: true,
    executableName: 'git-titan',
    appBundleId: 'com.shakilnadim.gittitan',
    appCopyright: `Copyright © ${new Date().getFullYear()} shakilnadim`,
    icon: process.platform === 'win32' ? './assets/git-titan-windows.ico' : './assets/git-titan-macos',
    // The license must travel with every copy of the app.
    extraResource: ['./LICENSE'],
    ignore: (path) => path !== '' && !/^\/(?:dist(?:-electron)?(?:\/|$)|package\.json$)/.test(path),
    ...(APPLE_SIGNING_IDENTITY && { osxSign: { identity: APPLE_SIGNING_IDENTITY, continueOnError: false } }),
    ...(notarize && { osxNotarize: { appleId: APPLE_ID, appleIdPassword: APPLE_APP_SPECIFIC_PASSWORD, teamId: APPLE_TEAM_ID } }),
  },
  hooks: {
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform !== 'darwin' || APPLE_SIGNING_IDENTITY) return;
      for (const folder of outputPaths) {
        for (const app of readdirSync(folder).filter((name) => name.endsWith('.app'))) {
          execFileSync('codesign', ['--force', '--deep', '--sign', '-', join(folder, app)], { stdio: 'inherit' });
          execFileSync('codesign', ['--verify', '--deep', '--strict', join(folder, app)], { stdio: 'inherit' });
        }
      }
    },
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        title: 'Git Titan',
        authors: 'shakilnadim',
        setupExe: 'Git Titan Setup.exe',
        setupIcon: './assets/git-titan-windows.ico',
      },
    },
    { name: '@electron-forge/maker-dmg' },
    {
      name: '@electron-forge/maker-deb',
      config: {
        options: {
          name: 'git-titan',
          productName: 'Git Titan',
          genericName: 'Git Client',
          bin: 'git-titan',
          icon: './public/assets/git-titan-macos.png',
          categories: ['Development'],
          maintainer: 'shakilnadim <shakilnadim@gmail.com>',
        },
      },
    },
  ],
};
