import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { DeviceEventEmitter, TouchableOpacity } from 'react-native';
import { StatusBannerContainer } from '../src/components/StatusBannerContainer';
import { useFlashNoteList } from '../src/hooks/useFlashNoteList';
import { flashNoteService } from '../src/services/FlashNoteService';
import { BATCH_SYNC_STATUS_CHANGED_EVENT } from '../src/constants/events';

const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => ({
    useNavigation: () => ({ navigate: mockNavigate }),
}));

jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

describe('StatusBannerContainer 与闪念重试/冲突路径隔离', () => {
    let renderer: Renderer.ReactTestRenderer | undefined;

    beforeEach(() => {
        jest.clearAllMocks();
        renderer = undefined;
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        if (renderer) {
            await act(async () => {
                renderer?.unmount();
            });
            renderer = undefined;
        }
    });

    it('未配置云同步时点击横幅应跳转到 ConnectionSettings', async () => {
        await act(async () => {
            renderer = Renderer.create(
                <StatusBannerContainer
                    syncStatus="not-configured"
                    conflictType={null}
                    checkSync={jest.fn()}
                />
            );
        });

        const touchables = renderer!.root.findAllByType(TouchableOpacity);
        expect(touchables).toHaveLength(1);

        await act(async () => {
            touchables[0].props.onPress();
        });

        expect(mockNavigate).toHaveBeenCalledWith('ConnectionSettings');
    });

    it('同时存在上传失败与冲突文件时，点击重试仅传出失败文件路径而不触发冲突强覆盖', async () => {
        const onRetryUpload = jest.fn();
        const onResolveUseCloud = jest.fn();
        const onResolveUseLocal = jest.fn();
        const onResolveSaveCopy = jest.fn();

        await act(async () => {
            renderer = Renderer.create(
                <StatusBannerContainer
                    syncStatus="conflict"
                    conflictType="bidirectional"
                    checkSync={jest.fn()}
                    uploadErrorFiles={['failed.md']}
                    conflictedFiles={['conflict.md']}
                    onRetryUpload={onRetryUpload}
                    onResolveUseCloud={onResolveUseCloud}
                    onResolveUseLocal={onResolveUseLocal}
                    onResolveSaveCopy={onResolveSaveCopy}
                />
            );
        });

        const buttons = renderer!.root.findAllByType(TouchableOpacity);
        expect(buttons).toHaveLength(1);

        await act(async () => {
            buttons[0].props.onPress();
        });

        expect(onRetryUpload).toHaveBeenCalledWith('failed.md');
        expect(onResolveUseLocal).not.toHaveBeenCalled();
        expect(onResolveUseCloud).not.toHaveBeenCalled();
        expect(onResolveSaveCopy).not.toHaveBeenCalled();
    });

    it('仅存在冲突文件时，点击三个解决按钮分别将冲突文件路径传给对应处理函数', async () => {
        const onResolveUseCloud = jest.fn();
        const onResolveUseLocal = jest.fn();
        const onResolveSaveCopy = jest.fn();

        await act(async () => {
            renderer = Renderer.create(
                <StatusBannerContainer
                    syncStatus="conflict"
                    conflictType="bidirectional"
                    checkSync={jest.fn()}
                    conflictedFiles={['conflict.md']}
                    onResolveUseCloud={onResolveUseCloud}
                    onResolveUseLocal={onResolveUseLocal}
                    onResolveSaveCopy={onResolveSaveCopy}
                />
            );
        });

        const buttons = renderer!.root.findAllByType(TouchableOpacity);
        expect(buttons).toHaveLength(3);

        await act(async () => {
            buttons[0].props.onPress();
            buttons[1].props.onPress();
            buttons[2].props.onPress();
        });

        expect(onResolveUseCloud).toHaveBeenCalledWith('conflict.md');
        expect(onResolveUseLocal).toHaveBeenCalledWith('conflict.md');
        expect(onResolveSaveCopy).toHaveBeenCalledWith('conflict.md');
    });

    it('useFlashNoteList 在同时有失败与冲突文件时，retryUpload 只带锁重试失败文件而绝不覆盖冲突文件', async () => {
        jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([]);
        jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        const retrySpy = jest.spyOn(flashNoteService, 'retryUploadForFile').mockResolvedValue(true);
        const resolveSpy = jest.spyOn(flashNoteService, 'resolveConflictForFile').mockResolvedValue(undefined);

        const Harness = () => {
            const hook = useFlashNoteList<{ id: string }>({ parser: () => [] });
            return (
                <StatusBannerContainer
                    syncStatus={hook.syncStatus}
                    conflictType={hook.conflictType}
                    checkSync={hook.checkSync}
                    conflictedFiles={hook.conflictedFiles}
                    uploadErrorFiles={hook.uploadErrorFiles}
                    onRetryUpload={path => {
                        void hook.retryUpload(path);
                    }}
                    onResolveUseCloud={path => {
                        void hook.resolveConflict('useCloud', path);
                    }}
                    onResolveUseLocal={path => {
                        void hook.resolveConflict('useLocal', path);
                    }}
                    onResolveSaveCopy={path => {
                        void hook.resolveConflict('saveCopy', path);
                    }}
                />
            );
        };

        await act(async () => {
            renderer = Renderer.create(<Harness />);
        });

        await act(async () => {
            DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                status: 'conflict',
                uploadErrors: ['failed.md'],
                conflicts: ['conflict.md'],
            });
        });

        const buttons = renderer!.root.findAllByType(TouchableOpacity);
        expect(buttons).toHaveLength(1);

        await act(async () => {
            buttons[0].props.onPress();
        });

        expect(retrySpy).toHaveBeenCalledWith('failed.md');
        expect(resolveSpy).not.toHaveBeenCalled();
    });
});
