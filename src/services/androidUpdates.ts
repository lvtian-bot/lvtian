import { AppState, Platform } from 'react-native';
import { nativeApplicationVersion } from 'expo-application';
import { createStore } from 'zustand/vanilla';
import { fsService } from './FileSystemService';
import { downloadToFile } from './NativeDownloadService';

const repository = 'lvtian-bot/lvtian';
const versionPattern = /^\d+\.\d+\.\d+$/;

interface Release {
    version: string;
    notes: string;
    size: number;
    url: string;
    sha256: string;
}

type UpdateState =
    | { status: 'idle' | 'checking' | 'latest' | 'checkFailed' }
    | { status: 'available' | 'verifying' | 'waiting' | 'opening' | 'ready'
        | 'downloadFailed' | 'invalid' | 'installFailed'; release: Release }
    | { status: 'downloading'; release: Release; percent: number };

export const androidUpdateStore = createStore<UpdateState>(() => ({ status: 'idle' }));
const publish = (state: UpdateState) => androidUpdateStore.setState(state, true);

function newerThanInstalled(version: string): boolean {
    if (!nativeApplicationVersion || !versionPattern.test(nativeApplicationVersion) || !versionPattern.test(version)) {
        throw new Error('Invalid version');
    }
    const installed = nativeApplicationVersion.split('.').map(Number);
    const candidate = version.split('.').map(Number);
    if (![...candidate, ...installed].every(Number.isSafeInteger)) throw new Error('Invalid version');
    const index = candidate.findIndex((part, i) => part !== installed[i]);
    return index >= 0 && candidate[index] > installed[index];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

export function parseAndroidRelease(data: unknown): Release | undefined {
    if (!isRecord(data) || data.draft !== false || data.prerelease !== false ||
        typeof data.tag_name !== 'string' || !data.tag_name.startsWith('v')) throw new Error('Invalid release');
    const version = data.tag_name.slice(1);
    if (!newerThanInstalled(version)) return;
    const filename = `Lvtian-${version}.apk`;
    const url = `https://github.com/${repository}/releases/download/v${version}/${filename}`;
    const assets: unknown[] = Array.isArray(data.assets) ? data.assets : [];
    const asset = assets.find(item => isRecord(item) && item.name === filename);
    if (!isRecord(asset) || asset.state !== 'uploaded' || asset.browser_download_url !== url ||
        typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
        typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
        throw new Error('Invalid release APK');
    }
    // 只展示纯文本，保留发布说明开头的升级提醒，去掉自动生成的逐条 PR 地址。
    const notes = typeof data.body === 'string' ? data.body.trim()
        .replace(/^#{1,6} +/gm, '').replace(/\*\*/g, '').replace(/^\* /gm, '• ')
        .replace(/ by @\S+ in https:\/\/github\.com\/lvtian-bot\/lvtian\/pull\/\d+\s*$/gm, '') : '';
    return { version, notes, size: asset.size, url, sha256: asset.digest.slice(7) };
}

export async function checkAndroidUpdate() {
    if (Platform.OS !== 'android' || updateBusy(androidUpdateStore.getState())) return;
    publish({ status: 'checking' });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
        const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
            headers: { Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache' },
            signal: controller.signal,
        });
        if (!response.ok) throw new Error('Release unavailable');
        const release = parseAndroidRelease(await response.json());
        publish(release ? { status: 'available', release } : { status: 'latest' });
    } catch {
        publish({ status: 'checkFailed' });
    } finally {
        clearTimeout(timeout);
    }
}

export function updateBusy(state: UpdateState) {
    return ['checking', 'downloading', 'verifying', 'waiting', 'opening'].includes(state.status);
}

export function dismissAndroidUpdate() {
    if (!updateBusy(androidUpdateStore.getState())) publish({ status: 'idle' });
}

export async function installAndroidUpdate() {
    const state = androidUpdateStore.getState();
    if (Platform.OS !== 'android' || !('release' in state) || updateBusy(state)) return;
    const { release } = state;
    let failure: 'downloadFailed' | 'invalid' | 'installFailed' = 'downloadFailed';
    try {
        const file = fsService.androidUpdateFile(release.version);
        const valid = async () => {
            try {
                return file.size === release.size && await file.digest('SHA-256') === release.sha256;
            } catch {
                return false;
            }
        };
        let verified = false;
        if (file.exists) {
            publish({ status: 'verifying', release });
            failure = 'invalid';
            verified = await valid();
            if (!verified) file.delete();
        }
        if (!verified) {
            failure = 'downloadFailed';
            publish({ status: 'downloading', release, percent: 0 });
            try { fsService.cleanAndroidUpdates(version => version !== release.version); } catch { /* 缓存清理不阻塞下载 */ }
            await downloadToFile(release.url, file.uri, {}, {
                timeoutMode: 'idle', timeoutMs: 90_000,
                onProgress(bytes) {
                    const current = androidUpdateStore.getState();
                    const percent = Math.min(100, Math.floor(bytes * 100 / release.size));
                    if (current.status === 'downloading' && percent > current.percent) {
                        publish({ status: 'downloading', release, percent });
                    }
                },
            });
            failure = 'invalid';
            publish({ status: 'verifying', release });
            if (!await valid()) {
                file.delete();
                publish({ status: 'invalid', release });
                return;
            }
        }
        if (AppState.currentState !== 'active') {
            publish({ status: 'waiting', release });
            return;
        }
        failure = 'installFailed';
        publish({ status: 'opening', release });
        // Android 通过 FileProvider 和 ACTION_VIEW 交给系统处理来源授权与安装确认。
        await file.preview({ mimeType: 'application/vnd.android.package-archive' });
        // 移交成功并不代表用户已安装。返回时允许手动继续，避免取消后反复拉起安装器。
        publish({ status: 'ready', release });
    } catch {
        publish({ status: failure, release });
    }
}

export function startAndroidUpdates() {
    if (Platform.OS !== 'android') return;
    try {
        fsService.cleanAndroidUpdates(version => !newerThanInstalled(version), true);
    } catch { /* 下次启动再清理 */ }
    const subscription = AppState.addEventListener('change', state => {
        const current = androidUpdateStore.getState();
        if (state === 'active' && current.status === 'waiting') {
            publish({ status: 'ready', release: current.release });
            installAndroidUpdate();
        }
    });
    return () => subscription.remove();
}
