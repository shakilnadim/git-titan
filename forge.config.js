module.exports = {
  packagerConfig: {
    asar: true,
    icon: './assets/git-titan-macos.icns',
    ignore: (path) => path !== '' && !/^\/(?:dist(?:-electron)?(?:\/|$)|package\.json$)/.test(path),
  },
  makers: [
    { name: '@electron-forge/maker-dmg' },
  ],
};
