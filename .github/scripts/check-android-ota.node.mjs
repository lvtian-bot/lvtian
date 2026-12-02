import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-android-ota.mjs', import.meta.url));

test('production OTA requires an Android APK built from the same native source', async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'android-ota-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const bin = path.join(root, 'bin');
    mkdirSync(repo);
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'gh'), '#!/usr/bin/env node\nconsole.log(process.env.TEST_RELEASE);\n', { mode: 0o755 });

    const write = (name, content) => writeFileSync(path.join(repo, name), content);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    const commit = (message) => {
        git('add', '.');
        git('-c', 'user.name=OTA test', '-c', 'user.email=ota@example.test', 'commit', '-qm', message);
    };
    const release = (version) => ({
        tagName: `v${version}`,
        isDraft: false,
        isPrerelease: false,
        assets: [{ name: `Lvtian-${version}.apk`, state: 'uploaded', size: 100 }],
    });
    const check = (published) => spawnSync(process.execPath, [script], {
        cwd: repo,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            TEST_RELEASE: JSON.stringify(published),
        },
    });

    git('init', '-q');
    git('remote', 'add', 'origin', repo);
    write('package.json', '{"version":"1.2.3"}');
    write('app.config.js', 'old native config');
    commit('Release');
    git('tag', 'v1.2.3');

    await t.test('allows JS from a later commit', () => {
        write('App.tsx', 'JS update');
        commit('JS update');
        assert.equal(check(release('1.2.3')).status, 0);
    });
    await t.test('blocks a release with no APK and an unpublished version', () => {
        assert.equal(check({ ...release('1.2.3'), assets: [] }).status, 2);
        write('package.json', '{"version":"1.2.4"}');
        assert.equal(check(release('1.2.3')).status, 2);
        write('package.json', '{"version":"1.2.3"}');
    });
    await t.test('blocks a new local Expo module even without dependency changes', () => {
        mkdirSync(path.join(repo, 'modules', 'recording-waveform'), { recursive: true });
        write('modules/recording-waveform/expo-module.config.json', '{}');
        assert.equal(check(release('1.2.3')).status, 2);
        rmSync(path.join(repo, 'modules'), { recursive: true });
    });
    await t.test('blocks a later JS commit when an earlier commit changed native code', () => {
        write('app.config.js', 'new native config');
        commit('Native changes');
        write('App.tsx', 'another JS update');
        commit('Later JS changes');
        assert.equal(check(release('1.2.3')).status, 2);
    });
    await t.test('allows OTA again after the new APK is released', () => {
        write('package.json', '{"version":"1.2.4"}');
        commit('New release');
        git('tag', 'v1.2.4');
        assert.equal(check(release('1.2.4')).status, 0);
    });
    await t.test('blocks uncommitted native changes and fails closed on an unavailable tag', () => {
        mkdirSync(path.join(repo, 'plugins'));
        write('plugins/new.js', 'untracked native config plugin');
        assert.equal(check(release('1.2.4')).status, 2);
        write('package.json', '{"version":"1.2.5"}');
        assert.equal(check(release('1.2.5')).status, 1);
    });
});
