import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { Desktop, Update } from './bridge';
import type { UpdateStatus } from './updates';

const desktop: Desktop = {
    tool: (workspace, messageId, toolId) => ipcRenderer.invoke('tool', workspace, messageId, toolId),
    preview: (workspace, request, file) => ipcRenderer.invoke('preview', workspace, request, file),
    save: request => ipcRenderer.invoke('save', request),
    dismiss: request => ipcRenderer.send('dismiss', request),
    reveal: request => ipcRenderer.send('reveal', request),
    browse: url => ipcRenderer.invoke('browse', url),
    version: () => ipcRenderer.invoke('app-version'),
    updateStatus: () => ipcRenderer.invoke('update-status'),
    update: action => ipcRenderer.send('update-action', action),
    onUpdate: listener => {
        const receive = (_event: IpcRendererEvent, status: UpdateStatus) => listener(status);
        ipcRenderer.on('update-status', receive);
        return () => { ipcRenderer.removeListener('update-status', receive); };
    },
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
