import { app } from 'electron';
import type { CancellationToken } from 'electron-updater';
import type { UpdateClient } from './updates';

export function windowsUpdate(progress: (percent: number) => void, error: () => void): UpdateClient {
    if (!app.isPackaged || process.platform !== 'win32') throw new Error('not_packaged');
    // 使用安装包内的 GitHub 发布配置，不接受渲染进程传入的地址或可执行文件路径。
    const { NsisUpdater } = require('electron-updater') as typeof import('electron-updater');
    const updater = new NsisUpdater();
    updater.logger = null;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
    updater.on('error', error);
    updater.on('download-progress', info => progress(info.percent));
    let token: CancellationToken | undefined;
    return {
        async check() {
            const result = await updater.checkForUpdates();
            if (!result) throw new Error('no_update_result');
            token = result.cancellationToken;
            return result.isUpdateAvailable ? result.updateInfo.version : undefined;
        },
        async download() {
            const files = await updater.downloadUpdate(token);
            if (!files.length) throw new Error('missing_installer');
        },
        cancel() { token?.cancel(); },
        install() { updater.quitAndInstall(true, true); },
    };
}
