import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { Desktop, Update } from './bridge';

const desktop: Desktop = {
    info: () => ipcRenderer.invoke('info'),
    copyKey: () => ipcRenderer.invoke('copy-key'),
    connect: address => ipcRenderer.send('connect', address),
    send: action => ipcRenderer.send('action', action),
    history: cursor => ipcRenderer.invoke('history', cursor),
    listen: listener => {
        const receive = (_event: IpcRendererEvent, update: Update) => listener(update);
        ipcRenderer.on('update', receive);
        return () => { ipcRenderer.removeListener('update', receive); };
    },
};
contextBridge.exposeInMainWorld('lvtian', desktop);
