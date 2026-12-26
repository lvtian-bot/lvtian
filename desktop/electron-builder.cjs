const { version } = require('../package.json');

module.exports = {
    appId: 'com.lvtian.desktop',
    productName: '绿天',
    extraMetadata: { version },
    directories: { output: 'release' },
    files: ['dist/**/*'],
    asar: true,
    win: {
        target: 'nsis',
        executableName: 'lvtian',
        icon: '../assets/icon.png',
    },
    nsis: {
        oneClick: false,
        allowToChangeInstallationDirectory: true,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: '绿天',
        artifactName: 'Lvtian-Setup-${version}.${ext}',
    },
    publish: { provider: 'github', owner: 'lvtian-bot', repo: 'lvtian' },
};
