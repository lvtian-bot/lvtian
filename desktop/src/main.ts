import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell, Notification } from 'electron';
import { writeFile } from 'node:fs/promises';
import { localGet, localSet } from './localData';
import { join } from 'node:path';
import { saveBytes } from './chatResources';
import { Delivery, webAddress, downloadName } from './delivery';
import type { Workspace } from './bridge';
import type { FileReference } from './chatResources';
import { Connection } from './connection';
import { formatShortFingerprint } from '../../src/services/deviceKeyCrypto';
import { readDevice, saveAddress, regenerateDevice } from './device';
import { version } from '../../package.json';
import { DesktopUpdates } from './updates';
import { windowsUpdate } from './windowsUpdate';
import { attachTray, showWindow } from './tray';

let window: BrowserWindow | undefined;
let connection: Connection | undefined;
let device: Awaited<ReturnType<typeof readDevice>> | undefined;
let reading: ReturnType<typeof readDevice> | undefined;

function createWindow() {
    const win = new BrowserWindow({
        width: 1100, height: 800, minWidth: 650, minHeight: 500,
        autoHideMenuBar: true, backgroundColor: '#F5F5F7',
        webPreferences: {
            preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
        },
    });
    window = win;
    if (process.platform === 'win32') attachTray(win, join(__dirname, 'tray.png'));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('did-start-loading', () => connection?.close());
    win.on('closed', () => { connection?.close(); window = undefined; });
    win.loadFile(join(__dirname, 'index.html'));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', () => {
        if (window) showWindow(window);
    });
    app.whenReady().then(() => {
        if (process.platform === 'win32') app.setAppUserModelId('com.lvtian.desktop');
        session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) =>
            wc === window?.webContents && permission === 'media' && details.mediaType === 'audio');
        session.defaultSession.setPermissionRequestHandler((wc, permission, done, details) =>
            done(wc === window?.webContents && permission === 'media' && 'mediaTypes' in details
                && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'));
        const updates = new DesktopUpdates(windowsUpdate, status => window?.webContents.send('update-status', status));
        ipcMain.handle('app-version', () => app.isPackaged ? app.getVersion() : version);
        ipcMain.handle('update-status', () => updates.current);
        ipcMain.on('update-action', (_event, action) => { updates.run(action); });
        ipcMain.handle('info', async () => {
            if (!device) {
                reading ??= readDevice().finally(() => { reading = undefined; });
                device = await reading;
            }
            connection ??= new Connection(device.seed, update => window?.webContents.send('update', update), address => {
                if (device && address !== device.info.address) {
                    saveAddress(address);
                    device.info.address = address;
                }
            });
            return { ...device.info, fingerprint: formatShortFingerprint(device.info.fingerprint) };
        });
        ipcMain.handle('copy-key', () => {
            if (!device) return false;
            clipboard.writeText(device.info.publicKey);
            return true;
        });
        ipcMain.on('connect', (_event, address) => {
            if (typeof address === 'string') connection?.connect(address);
        });
        ipcMain.on('action', (_event, action, target: Workspace) => {
            if (resources(target)) connection?.send(action);
        });
        ipcMain.handle('history', (_event, cursor) => connection?.history(cursor) ?? null);
        let delivery: Delivery | undefined;
        const resources = (target: Workspace) => connection?.chatResources(target?.address, target?.scope);
        ipcMain.handle('request', (_event, target, path, body) =>
            connection?.request(target, path, body) ?? { status: 0, data: null });
        ipcMain.handle('local-get', (_event, target, key) => localGet(device?.info.fingerprint ?? '', target, key));
        ipcMain.handle('local-set', (_event, target, key, value) => localSet(device?.info.fingerprint ?? '', target, key, value));
        ipcMain.handle('copy-text', (_event, value) => {
            if (typeof value !== 'string' || value.length > 10 * 1024 * 1024) return false;
            clipboard.writeText(value);
            return true;
        });
        ipcMain.handle('audio', (_event, target, id, size) => resources(target)?.audio(id, size).catch(() => null) ?? null);
        ipcMain.handle('renew', async () => {
            if (!device || !await regenerateDevice()) return false;
            connection?.close();
            connection = undefined;
            device = undefined;
            reading = undefined;
            window?.reload();
            return true;
        });
        ipcMain.handle('save-attachment', async (_event, name, data, encoding) => {
            if (!window || typeof name !== 'string' || typeof data !== 'string' || !['base64', 'utf8'].includes(encoding)
                || data.length > 15 * 1024 * 1024 || Buffer.byteLength(data, encoding) > 10 * 1024 * 1024) return false;
            const result = await dialog.showSaveDialog(window, { defaultPath: join(app.getPath('downloads'), downloadName(name)) });
            if (result.canceled || !result.filePath) return false;
            await saveBytes(result.filePath, Buffer.from(data, encoding));
            return true;
        });
        ipcMain.handle('diagnostics', async () => {
            if (!window) return false;
            const result = await dialog.showSaveDialog(window, { defaultPath: 'lvtian-diagnostics.json' });
            if (result.canceled || !result.filePath) return false;
            await writeFile(result.filePath, JSON.stringify({ version, platform: process.platform, architecture: process.arch,
                electron: process.versions.electron, connected: connection?.online ?? false, time: new Date().toISOString() }, null, 2));
            return true;
        });
        ipcMain.on('notice', (_event, target, id, title, text) => {
            const client = resources(target);
            if (!client || typeof id !== 'string' || typeof title !== 'string' || typeof text !== 'string'
                || !Notification.isSupported()) return;
            const notification = new Notification({ title: title.slice(0, 80), body: text.slice(0, 240) });
            notification.on('click', () => {
                if (!window || !resources(target)) return;
                showWindow(window);
                window.webContents.send('notice-click', target, id);
            });
            notification.show();
        });
        ipcMain.handle('tool', async (_event, target: Workspace, messageId: string, toolId: string) =>
            resources(target)?.tool(messageId, toolId).catch(() => null) ?? null);
        ipcMain.handle('preview', async (_event, target: Workspace, request: string, file: FileReference) => {
            const client = resources(target);
            if (!client || typeof request !== 'string' || !request) return null;
            delivery?.close();
            const current = delivery = new Delivery(request, client);
            try { return await current.open(file); }
            catch { current.close(); return null; }
        });
        ipcMain.handle('save', (_event, request) => {
            const win = window;
            if (!win || !delivery || delivery.request !== request) return 'failed';
            return delivery.save(async name => {
                const result = await dialog.showSaveDialog(win, { defaultPath: join(app.getPath('downloads'), name) });
                return result.canceled ? undefined : result.filePath;
            });
        });
        ipcMain.on('dismiss', (_event, request) => {
            if (delivery && delivery.request === request) {
                delivery.close();
                delivery = undefined;
            }
        });
        ipcMain.on('reveal', (_event, request) => {
            if (delivery?.savedPath && delivery.request === request) shell.showItemInFolder(delivery.savedPath);
        });
        ipcMain.handle('browse', async (_event, href: string) => {
            const url = webAddress(href);
            if (!url) return false;
            try { await shell.openExternal(url); return true; } catch { return false; }
        });
        createWindow();
        app.on('activate', () => { if (!window) createWindow(); });
    });
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
