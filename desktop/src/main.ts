import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron';
import { join } from 'node:path';
import { Delivery, webAddress } from './delivery';
import type { Workspace } from './bridge';
import type { FileReference } from './chatResources';
import { Connection } from './connection';
import { formatShortFingerprint } from '../../src/services/deviceKeyCrypto';
import { readDevice, saveAddress } from './device';
import { version } from '../../package.json';
import { DesktopUpdates } from './updates';
import { windowsUpdate } from './windowsUpdate';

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
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('did-start-loading', () => connection?.close());
    win.on('closed', () => { connection?.close(); window = undefined; });
    win.loadFile(join(__dirname, 'index.html'));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', () => {
        if (window?.isMinimized()) window.restore();
        window?.focus();
    });
    app.whenReady().then(() => {
        session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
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
        ipcMain.on('action', (_event, action) => connection?.send(action));
        ipcMain.handle('history', (_event, cursor) => connection?.history(cursor) ?? null);
        let delivery: Delivery | undefined;
        const resources = (target: Workspace) => connection?.chatResources(target?.address, target?.scope);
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
