import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, BackHandler, FlatList, Text, TouchableOpacity } from 'react-native';
import { NavigationContext } from '@react-navigation/native';
import { fsService } from '../src/services/FileSystemService';
import { ServerFileScreen } from '../src/screens/ServerFileScreen';
import { serverFileService } from '../src/services/ServerFileService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import type { ServerDirectoryListing, ServerFileItem } from '../src/types/assistantProtocol';
import { RenameDialog } from '../src/components/RenameDialog';
import { ActionSheetModal } from '../src/components/ActionSheetModal';

jest.mock('../src/services/ServerFileService', () => ({
    serverFileService: { getSystemInfo: jest.fn(), listDirectory: jest.fn(), downloadFile: jest.fn(), deleteFile: jest.fn(), renameFile: jest.fn() },
}));
jest.mock('../src/components/settings', () => ({
    useSettingsFont: () => ({ chatBody: 16, chatHeading2: 20 }),
}));
jest.mock('react-i18next', () => {
    // Keep t stable: a fresh function on every render would hide the missing identity dependency.
    const t = (key: string) => key;
    return { useTranslation: () => ({ t }) };
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}
const item = (name: string, path: string, isDirectory = false): ServerFileItem => ({ name, path, isDirectory, extension: '.txt', size: 12, mtime: 0 });
const listing = (currentPath: string, name = 'file', parentPath: string | null = null): ServerDirectoryListing => ({
    currentPath, parentPath, items: [item(name, `${currentPath}/${name}`)],
});

describe('ServerFileScreen identity and focus lifecycle', () => {
    let renderer: Renderer.ReactTestRenderer | undefined;
    let focused: boolean;
    let listeners: Record<'focus' | 'blur', Set<() => void>>;
    let navigation: React.ContextType<typeof NavigationContext>;
    const getInfo = jest.mocked(serverFileService.getSystemInfo);
    const list = jest.mocked(serverFileService.listDirectory);
    const texts = () => renderer!.root.findAllByType(Text).map(node => node.props.children);
    const loading = () => renderer!.root.findAllByType(FlatList).length ? 0 : 1;
    const mount = async (params?: { folder: 'workspace' | 'permanentNotes'; initialPath: string }) => {
        await act(async () => {
            renderer = Renderer.create(<NavigationContext.Provider value={navigation}><ServerFileScreen
                route={{ key: 'files', name: 'ServerFileList', params }} /></NavigationContext.Provider>);
        });
    };
    const focus = async (value: boolean) => {
        await act(async () => {
            focused = value;
            [...listeners[value ? 'focus' : 'blur']].forEach(listener => listener());
        });
    };
    const switchIdentity = async (change: { serverUrl?: string; deviceKeyFingerprint?: string }) => {
        await act(async () => { useAssistantStore.setState(change); });
    };
    const press = async (label: string) => {
        const text = renderer!.root.findAllByType(Text).find(node => node.props.children === label)!;
        let parent = text.parent;
        while (parent && parent.type !== TouchableOpacity) parent = parent.parent;
        expect(parent).not.toBeNull();
        await act(async () => { parent!.props.onPress(); });
    };
    const pull = async () => {
        await act(async () => { renderer!.root.findByType(FlatList).props.refreshControl.props.onRefresh(); });
    };

    beforeEach(() => {
        for (const file of fsService.displayCacheDirectory().list()) file.delete();
        focused = true;
        listeners = { focus: new Set(), blur: new Set() };
        // Use the real useFocusEffect; navigation events and isFocused are its only mocked inputs.
        navigation = {
            isFocused: () => focused,
            addListener: (event: 'focus' | 'blur', listener: () => void) => {
                listeners[event].add(listener);
                return () => { listeners[event].delete(listener); };
            },
            navigate: jest.fn(),
        } as unknown as React.ContextType<typeof NavigationContext>;
        useAssistantStore.setState({ serverUrl: 'http://server-a', deviceKeyFingerprint: 'token-a', credentialsStatus: 'ready' });
        getInfo.mockReset();
        list.mockReset().mockImplementation(async path => listing(path || '/home/a'));
    });
    afterEach(async () => {
        if (renderer) await act(async () => { renderer!.unmount(); });
        renderer = undefined;
        jest.restoreAllMocks();
    });

    it('cold atomic credential initialization starts exactly one HOME request', async () => {
        useAssistantStore.setState({ serverUrl: '', deviceKeyFingerprint: '', credentialsStatus: 'loading' });
        await mount();
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(texts()).toContain('assistant.unconfiguredTitle');
        await act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://server-a', deviceKeyFingerprint: 'token-a', credentialsStatus: 'ready' });
        });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list.mock.calls).toEqual([[undefined]]);
        expect(texts()).toContain('/home/a');
        expect(loading()).toBe(0);
        await focus(true); // Duplicate initial focus events do not issue another request.
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('再次进入目录先展示上次列表，远端确认前不可用缓存版本改名或删除', async () => {
        await mount();
        await act(async () => renderer!.unmount());
        const pending = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(pending.promise);
        await mount();
        expect(texts()).toContain('file');
        expect(loading()).toBe(0);
        expect(renderer!.root.findAllByType(TouchableOpacity).some(node => node.props.onLongPress)).toBe(false);
        await act(async () => pending.resolve(listing('/home/a', 'updated')));
        expect(texts()).not.toContain('file');
        expect(texts()).toContain('updated');
        expect(renderer!.root.findAllByType(TouchableOpacity).some(node => node.props.onLongPress)).toBe(true);
    });

    it('长按只显示文件操作，取消确认不删除，确认后刷新目录', async () => {
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const remove = jest.mocked(serverFileService.deleteFile).mockResolvedValue(undefined);
        try {
            await mount();
            const row = renderer!.root.findAllByType(TouchableOpacity).find(node => node.props.onLongPress)!;
            await act(async () => row.props.onLongPress());
            const menu = renderer!.root.findByType(ActionSheetModal);
            const actions = menu.props.actions as { label: string; onPress: () => void }[];
            expect(actions.map(action => action.label)).toEqual(['common.download', 'common.rename', 'common.delete']);
            await act(async () => {
                menu.props.onCancel();
                actions[2].onPress();
            });
            expect(remove).not.toHaveBeenCalled();
            expect(alert.mock.lastCall?.[1]).toBe('browser.confirmDeleteOriginal');
            const buttons = alert.mock.lastCall?.[2];
            expect(buttons?.[0].style).toBe('cancel');
            await act(async () => buttons?.[1].onPress?.());
            expect(remove).toHaveBeenCalledWith('/home/a/file', 0);
            expect(list).toHaveBeenCalledTimes(2);
        } finally {
            alert.mockRestore();
        }
    });

    it.each(['delete', 'rename'] as const)('同目录下拉中完成 %s 后重新读取，旧响应不能恢复旧文件名', async action => {
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const stale = deferred<ServerDirectoryListing>();
        const fresh = deferred<ServerDirectoryListing>();
        await mount();
        list.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
        await pull();
        await pull();
        expect(list).toHaveBeenCalledTimes(2);
        const row = renderer!.root.findAllByType(TouchableOpacity).find(node => node.props.onLongPress)!;
        await act(async () => row.props.onLongPress());
        const menu = renderer!.root.findByType(ActionSheetModal);
        await act(async () => {
            menu.props.onCancel();
            menu.props.actions[action === 'delete' ? 2 : 1].onPress();
        });
        if (action === 'delete') {
            await act(async () => alert.mock.lastCall?.[2]?.[1].onPress?.());
        } else {
            const dialog = renderer!.root.findByType(RenameDialog);
            await act(async () => { dialog.props.onConfirm('new'); dialog.props.onCancel(); });
        }
        expect(list).toHaveBeenCalledTimes(3);
        const after = listing('/home/a', 'new');
        if (action === 'delete') after.items = [];
        await act(async () => fresh.resolve(after));
        await act(async () => stale.resolve(listing('/home/a')));
        expect(texts()).not.toContain('file');
        expect(texts()).toContain(action === 'delete' ? 'browser.emptyDirectory' : 'new');
        await focus(false);
        await focus(true);
        expect(list).toHaveBeenCalledTimes(3);
    });

    it.each(['key', 'URL'] as const)('%s switch during first HOME request starts the new HOME and ignores stale resolve/finally', async kind => {
        const oldListing = deferred<ServerDirectoryListing>();
        const newListing = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(oldListing.promise).mockReturnValueOnce(newListing.promise);
        await mount();
        expect(loading()).toBe(1);
        await switchIdentity(kind === 'key' ? { deviceKeyFingerprint: 'token-b' } : { serverUrl: 'http://server-b' });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list.mock.calls).toEqual([[undefined], [undefined]]);
        await act(async () => { oldListing.resolve(listing('/stale-home', 'stale-file')); });
        expect(texts()).not.toContain('/stale-home');
        expect(texts()).not.toContain('stale-file');
        expect(loading()).toBe(1); // Old finally must not clear the new request's loading state.
        await act(async () => { newListing.resolve(listing('/home/b', 'new-file')); });
        expect(texts()).toContain('new-file');
        expect(texts()).toContain('/home/b');
        expect(loading()).toBe(0);
    });

    it.each(['resolve', 'reject'] as const)('stale first directory %s cannot overwrite new HOME or finish its loading', async outcome => {
        const oldListing = deferred<ServerDirectoryListing>();
        const newListing = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(oldListing.promise).mockReturnValueOnce(newListing.promise);
        await mount();
        await switchIdentity({ deviceKeyFingerprint: 'token-b' });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list.mock.calls).toEqual([[undefined], [undefined]]);
        await act(async () => {
            if (outcome === 'resolve') oldListing.resolve(listing('/stale-dir', 'stale-file'));
            else oldListing.reject(new Error('stale failure'));
        });
        expect(texts()).not.toContain('/stale-dir');
        expect(texts()).not.toContain('stale failure');
        expect(loading()).toBe(1);
        await act(async () => { newListing.resolve(listing('/home/b', 'new-file')); });
        expect(texts()).toContain('new-file');
        expect(texts()).toContain('/home/b');
        expect(loading()).toBe(0);
    });

    it('a loaded subdirectory identity switch clears its path, parent, items and truncation before loading new HOME', async () => {
        list.mockResolvedValueOnce({ currentPath: '/home/a', parentPath: null, items: [item('subdir', '/home/a/subdir', true)] });
        await mount();
        list.mockResolvedValueOnce({ ...listing('/home/a/subdir', 'old-file', '/home/a'), truncated: true });
        await press('subdir');
        expect(texts()).toContain('/home/a/subdir');
        expect(texts()).toContain('browser.directoryTruncated');
        const pending = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(pending.promise);
        await switchIdentity({ serverUrl: 'http://server-b' });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).toHaveBeenLastCalledWith(undefined);
        expect(texts()).toContain('/');
        expect(texts()).not.toContain('/home/a/subdir');
        expect(texts()).not.toContain('old-file');
        expect(texts()).not.toContain('browser.directoryTruncated');
        expect(renderer!.root.findAllByType(TouchableOpacity)[0].props.disabled).toBe(true);
        await act(async () => { pending.resolve(listing('/home/b')); });
        expect(texts()).toContain('/home/b');
    });

    it('identity change while unfocused clears errors/data but makes no request until refocus', async () => {
        await mount();
        list.mockRejectedValueOnce(new Error('old error'));
        await pull();
        expect(texts()).toContain('file');
        expect(texts()).not.toContain('old error');
        await focus(false);
        await switchIdentity({ deviceKeyFingerprint: 'token-b' });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledTimes(2);
        expect(texts()).not.toContain('old error');
        expect(texts()).not.toContain('file');
        expect(texts()).toContain('/');
        expect(loading()).toBe(0);
        list.mockResolvedValueOnce(listing('/home/b'));
        await focus(true);
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).toHaveBeenLastCalledWith(undefined);
        expect(texts()).toContain('/home/b');
    });

    it('unfocused identity invalidation clears both loading and refreshing even when old requests settle later', async () => {
        const initial = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(initial.promise);
        await mount();
        await focus(false);
        await switchIdentity({ deviceKeyFingerprint: 'token-b' });
        expect(getInfo).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledTimes(1);
        expect(loading()).toBe(0);
        expect(renderer!.root.findByType(FlatList).props.refreshControl.props.refreshing).toBe(false);
        await act(async () => { initial.reject(new Error('stale initial error')); });
        expect(texts()).not.toContain('stale initial error');
        list.mockResolvedValueOnce(listing('/home/b'));
        await focus(true);
        const refresh = deferred<ServerDirectoryListing>();
        list.mockReturnValueOnce(refresh.promise);
        await pull();
        expect(renderer!.root.findByType(FlatList).props.refreshControl.props.refreshing).toBe(false);
        await focus(false);
        await switchIdentity({ deviceKeyFingerprint: 'token-c' });
        expect(renderer!.root.findByType(FlatList).props.refreshControl.props.refreshing).toBe(false);
        expect(list).toHaveBeenCalledTimes(3);
        await act(async () => { refresh.resolve(listing('/stale-refresh', 'stale-file')); });
        expect(texts()).not.toContain('stale-file');
        expect(texts()).not.toContain('/stale-refresh');
        list.mockResolvedValueOnce(listing('/home/c'));
        await focus(true);
        expect(list).toHaveBeenLastCalledWith(undefined);
        expect(texts()).toContain('/home/c');
    });

    it.each(['hardware', 'button'])('loading a child then going back with %s keeps the original folder', async method => {
        const subscribe = jest.spyOn(BackHandler, 'addEventListener');
        try {
            list.mockResolvedValueOnce({ currentPath: '/home/a', parentPath: null, items: [item('child', '/home/a/child', true)] });
            await mount();
            const pending = deferred<ServerDirectoryListing>();
            list.mockReturnValueOnce(pending.promise);
            await press('child');
            expect(loading()).toBe(1);
            if (method === 'hardware') {
                const back = subscribe.mock.calls.at(-1)?.[1];
                await act(async () => { expect(back?.({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(true); });
            } else {
                await press('browser.parentDir');
            }
            expect(loading()).toBe(0);
            expect(texts()).toContain('child');
            await act(async () => pending.resolve(listing('/home/a/child', 'stale-child')));
            expect(texts()).toContain('/home/a');
            expect(texts()).not.toContain('stale-child');
        } finally {
            subscribe.mockRestore();
        }
    });

    it('快捷入口按系统返回键退出，仍可主动进入上一级', async () => {
        const subscribe = jest.spyOn(BackHandler, 'addEventListener');
        try {
            const folder = '/home/a/work';
            list.mockResolvedValueOnce(listing(folder, 'file', '/home/a'));
            await mount({ folder: 'workspace', initialPath: folder });
            expect(list).toHaveBeenCalledWith(folder);
            const back = subscribe.mock.calls.at(-1)?.[1];
            expect(back?.({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(false);
            await press('browser.parentDir');
            expect(list).toHaveBeenLastCalledWith('/home/a');
        } finally {
            subscribe.mockRestore();
        }
    });

    it('regular return refreshes the current subdirectory without requesting system info', async () => {
        list.mockResolvedValueOnce({ currentPath: '/home/a', parentPath: null, items: [item('subdir', '/home/a/subdir', true)] });
        await mount();
        await press('subdir');
        await focus(false);
        expect(list).toHaveBeenCalledTimes(2);
        await focus(true);
        expect(list).toHaveBeenCalledTimes(2);
        await focus(false);
        jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 30_001);
        list.mockResolvedValueOnce(listing('/home/a/subdir', 'externally-added', '/home/a'));
        await focus(true);
        expect(list).toHaveBeenCalledTimes(3);
        expect(list).toHaveBeenLastCalledWith('/home/a/subdir');
        expect(getInfo).not.toHaveBeenCalled();
        expect(texts()).toContain('externally-added');
    });

    it('new identity listing errors finish loading and recover on return', async () => {
        await mount();
        list.mockRejectedValueOnce(new Error('new identity error'));
        await switchIdentity({ deviceKeyFingerprint: 'token-b' });
        expect(texts()).toContain('browser.loadingFailedTitle');
        expect(loading()).toBe(0);
        expect(texts()).not.toContain('file');
        list.mockResolvedValueOnce(listing('/home/b'));
        await focus(false);
        await focus(true);
        expect(getInfo).not.toHaveBeenCalled();
        expect(texts()).not.toContain('new identity error');
        expect(texts()).toContain('/home/b');
        expect(texts()).toContain('file');
        expect(loading()).toBe(0);
    });
});
