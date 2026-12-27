import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { Desktop, Update, Workspace } from './bridge';
import type { UpdateStatus } from './updates';

const desktop: Desktop = {
    trayLanguage: language => ipcRenderer.send('tray-language', language),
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
    send: (action, workspace) => ipcRenderer.send('action', action, workspace),
    request: (workspace, path, body) => ipcRenderer.invoke('request', workspace, path, body),
    localGet: (workspace, key) => ipcRenderer.invoke('local-get', workspace, key),
    localSet: (workspace, key, value) => ipcRenderer.invoke('local-set', workspace, key, value),
    saveAttachment: (name, data, encoding) => ipcRenderer.invoke('save-attachment', name, data, encoding),
    audio: (workspace, id, size) => ipcRenderer.invoke('audio', workspace, id, size),
    copyText: value => ipcRenderer.invoke('copy-text', value),
    renew: () => ipcRenderer.invoke('renew'),
    diagnostics: () => ipcRenderer.invoke('diagnostics'),
    notice: (workspace, id, title, text) => ipcRenderer.send('notice', workspace, id, title, text),
    onNotice: listener => {
        const receive = (_event: IpcRendererEvent, workspace: Workspace, id: string) => listener(workspace, id);
        ipcRenderer.on('notice-click', receive);
        return () => { ipcRenderer.removeListener('notice-click', receive); };
    },
    history: cursor => ipcRenderer.invoke('history', cursor),
    listen: listener => {
        const receive = (_event: IpcRendererEvent, update: Update) => listener(update);
        ipcRenderer.on('update', receive);
        return () => { ipcRenderer.removeListener('update', receive); };
    },
};
contextBridge.exposeInMainWorld('lvtian', desktop);
