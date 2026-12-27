import { app, ipcMain, Menu, nativeImage, Tray, type BrowserWindow, type IpcMainEvent } from 'electron';

export function showWindow(win: BrowserWindow) {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

export function attachTray(win: BrowserWindow, iconPath: string) {
    const open = () => showWindow(win);
    let tray: Tray | undefined;
    function setMenu(zh: boolean) {
        tray?.setContextMenu(Menu.buildFromTemplate([
            { label: zh ? '打开绿天' : 'Open Lvtian', click: open },
            { type: 'separator' },
            { label: zh ? '退出绿天' : 'Quit Lvtian', click: () => app.quit() },
        ]));
    }
    try {
        const icon = nativeImage.createFromPath(iconPath);
        if (icon.isEmpty()) return;
        tray = new Tray(icon.resize({ width: 32, height: 32 }));
        tray.setToolTip('绿天');
        tray.on('click', open);
        setMenu(app.getLocale().startsWith('zh'));
    } catch {
        // 无法创建托盘入口时保留关窗退出，避免留下无法恢复的后台进程。
        tray?.destroy();
        return;
    }

    const changeLanguage = (event: IpcMainEvent, language: unknown) => {
        if (event.sender === win.webContents && (language === 'zh' || language === 'en')) setMenu(language === 'zh');
    };
    ipcMain.on('tray-language', changeLanguage);
    let quitting = false;
    const beforeQuit = () => { quitting = true; };
    app.on('before-quit', beforeQuit);
    win.on('close', event => {
        if (quitting || tray.isDestroyed()) return;
        event.preventDefault();
        win.hide();
    });
    win.webContents.on('will-prevent-unload', () => {
        // 录音尚未保存，保留页面的退出保护，并让下次关窗仍能隐藏。
        if (!quitting) return;
        quitting = false;
        open();
    });
    win.once('closed', () => {
        app.off('before-quit', beforeQuit);
        ipcMain.off('tray-language', changeLanguage);
        tray.destroy();
    });
}
