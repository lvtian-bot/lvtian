import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { TouchableOpacity } from 'react-native';
import { StatusBannerContainer } from '../src/components/StatusBannerContainer';
const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => ({
    useNavigation: () => ({ navigate: mockNavigate }),
}));

jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

describe('StatusBannerContainer 与闪念失败重试', () => {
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
                    uploadErrorFiles={[]}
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

    it('提交失败仅提供重试，不显示文件覆盖操作', async () => {
        const retry = jest.fn();
        await act(async () => {
            renderer = Renderer.create(
                <StatusBannerContainer syncStatus="error" checkSync={retry} uploadErrorFiles={['notes.md']} />
            );
        });
        const buttons = renderer!.root.findAllByType(TouchableOpacity);
        expect(buttons).toHaveLength(1);
        await act(async () => { buttons[0].props.onPress(); });
        expect(retry).toHaveBeenCalledTimes(1);
    });
});
