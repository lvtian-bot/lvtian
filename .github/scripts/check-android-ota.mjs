import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const nativePaths = [
    'package.json', 'package-lock.json', 'app.config.js', 'eas.json',
    'plugins/', 'modules/', 'patches/', 'assets/', 'android/', 'ios/',
];
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim();

function blocked(reason) {
    console.log(reason);
    process.exitCode = 2;
}

function checkProductionApk() {
    const repository = run('git', ['remote', 'get-url', 'origin']);
    const release = JSON.parse(run('gh', [
        'release', 'view', '--repo', repository, '--json', 'tagName,isDraft,isPrerelease,assets',
    ]));
    const { tagName } = release;
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
    if (tagName !== `v${version}` || !/^v\d+\.\d+\.\d+$/.test(tagName)) {
        return blocked(`Android ${version} 的正式 APK 尚未发布，已跳过生产 OTA。`);
    }
    if (release.isDraft || release.isPrerelease || !release.assets.some(
        asset => asset.name === `Lvtian-${version}.apk` && asset.state === 'uploaded' && asset.size > 0,
    )) {
        return blocked(`GitHub Release ${tagName} 缺少正式 Android APK，已跳过生产 OTA。`);
    }

    execFileSync('git', ['fetch', '--no-tags', 'origin', 'tag', tagName], { stdio: 'inherit' });
    const releasedCommit = run('git', ['rev-parse', `refs/tags/${tagName}^{commit}`]);
    // Compare the source being published with the installed binary's source, including uncommitted changes.
    const changed = run('git', ['diff', '--name-only', releasedCommit, '--', ...nativePaths]);
    const untracked = run('git', ['ls-files', '--others', '--exclude-standard', '--', ...nativePaths]);
    if (changed || untracked) {
        return blocked(`当前原生配置与正式 APK ${tagName} 不一致，需先发布新版本 APK。已跳过生产 OTA。`);
    }
    console.log(`已核对生产 APK ${tagName}，当前原生配置与该版本一致。`);
}

checkProductionApk();
