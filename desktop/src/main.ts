import { app, BrowserWindow, clipboard, ipcMain, session } from 'electron';
import { join } from 'node:path';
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
        createWindow();
        app.on('activate', () => { if (!window) createWindow(); });
    });
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
