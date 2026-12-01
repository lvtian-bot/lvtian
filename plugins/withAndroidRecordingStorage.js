const { copyFile, mkdir } = require('node:fs/promises');
const path = require('node:path');
const { withMainApplication } = require('@expo/config-plugins');

module.exports = config => withMainApplication(config, async mod => {
    const { path: applicationPath, contents } = mod.modResults;
    const packages = 'PackageList(this).packages.apply {';
    const registration = 'add(expo.modules.lvtianrecordings.RecordingStoragePackage())';
    if (!contents.includes(packages)) throw new Error('Unable to register Android recording storage');

    const directory = path.join(path.dirname(applicationPath), 'recordings');
    await mkdir(directory, { recursive: true });
    for (const file of ['RecordingStorage.kt', 'RecordingStoragePackage.kt']) {
        await copyFile(path.join(__dirname, 'android-recording-storage', file), path.join(directory, file));
    }
    if (!contents.includes(registration)) {
        mod.modResults.contents = contents.replace(packages, `${packages}\n          ${registration}`);
    }
    return mod;
});
