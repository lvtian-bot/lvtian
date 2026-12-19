import React from 'react';
import { AccessibilityInfo, Text, View } from 'react-native';
import { useIsFocused, usePreventRemove, type NavigationAction } from '@react-navigation/native';
import * as Reanimated from 'react-native-reanimated';
import ReactTestRenderer from 'react-test-renderer';
import { WorkOverviewSourceContext, WorkOverviewTransition, useOverviewMotion } from '../src/navigation/WorkOverviewTransition';
import { getAvatarClip, getOverviewClip, isOverviewBackAction } from '../src/navigation/workOverviewGeometry';

jest.mock('@react-navigation/native', () => ({ useIsFocused: jest.fn(), usePreventRemove: jest.fn() }));
// Replace the preset's class mock so createNodeMock supplies the measurement methods.
jest.mock('react-native/Libraries/Components/View/View', () => ({ __esModule: true, default: 'View' }));

const avatar = { x: 176, y: 75, width: 60, height: 60 };
const scene = { x: 13, y: 24, width: 387, height: 723 };
const goBack = { type: 'GO_BACK' };

describe('工作总览裁剪范围', () => {
    it.each([50, 60, 70])('从实际 %i dp 圆形位置抵达整页', size => {
        const clip = getAvatarClip({ ...avatar, width: size, height: size }, scene);
        expect(getOverviewClip(clip, 0)).toEqual({ left: 163, right: 224 - size, top: 51, bottom: 672 - size, radius: size / 2 });
        expect(getOverviewClip(clip, 1)).toEqual({ left: 0, right: 0, top: 0, bottom: 0, radius: 0 });
        const halfway = getOverviewClip(clip, 0.5);
        expect(halfway.left).toBe(81.5);
        expect(halfway.radius).toBe(size / 4);
    });

    it('没有有效头像或工作总览场景时不构造转场', () => {
        expect(getAvatarClip(null, scene)).toBeNull();
        expect(getAvatarClip(avatar, null)).toBeNull();
        expect(getAvatarClip(avatar, { ...scene, height: 0 })).toBeNull();
        expect(getAvatarClip({ ...avatar, width: NaN }, scene)).toBeNull();
        expect(getAvatarClip({ ...avatar, y: 0 }, scene)).toBeNull();
    });

    it('仅把回退工作总览一层当成关闭', () => {
        expect(isOverviewBackAction(goBack, 'chat')).toBe(true);
        expect(isOverviewBackAction({ type: 'POP', payload: { count: 1 }, target: 'chat' }, 'chat')).toBe(true);
        expect(isOverviewBackAction({ ...goBack, target: 'root' }, 'chat')).toBe(false);
        expect(isOverviewBackAction({ type: 'POP', payload: { count: 2 }, target: 'chat' }, 'chat')).toBe(false);
        expect(isOverviewBackAction({ type: 'RESET' }, 'chat')).toBe(false);
    });
});

describe('工作总览转场与导航', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    const finishes: NonNullable<Parameters<typeof Reanimated.withTiming>[2]>[] = [];
    const readMotion = jest.fn<Promise<boolean>, []>();
    const startAnimation = jest.mocked(Reanimated.withTiming);
    const readAvatar = jest.fn();
    const navigation = { goBack: jest.fn(), getState: () => ({ key: 'chat' }), dispatch: jest.fn(), isFocused: jest.fn() };
    let changeMotion: (value: boolean) => void;

    beforeEach(() => {
        jest.clearAllMocks();
        readMotion.mockResolvedValue(false);
        jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockImplementation(readMotion);
        jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((_event, handler) => {
            changeMotion = handler as unknown as (value: boolean) => void;
            return { remove: jest.fn() } as ReturnType<typeof AccessibilityInfo.addEventListener>;
        });
        navigation.isFocused.mockReturnValue(true);
        jest.mocked(useIsFocused).mockReturnValue(true);
        finishes.length = 0;
        startAnimation.mockImplementation((to, _config, complete) => {
            if (complete) finishes.push(complete);
            return to;
        });
    });

    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        jest.restoreAllMocks();
    });

    async function mount(validAnchor = true, sendLayout = true) {
        readAvatar.mockImplementation(callback => callback(avatar.x, avatar.y, validAnchor ? avatar.width : 0, avatar.height));
        type ViewHost = React.ComponentRef<typeof View>;
        const avatarRef = { current: { measureInWindow: readAvatar } as unknown as ViewHost };
        const Source = () => (
            <WorkOverviewSourceContext.Provider value={{ avatar: avatarRef, motion: useOverviewMotion() }}>
                <WorkOverviewTransition navigation={navigation as unknown as React.ComponentProps<typeof WorkOverviewTransition>['navigation']}>
                    <Text>Overview</Text>
                </WorkOverviewTransition>
            </WorkOverviewSourceContext.Provider>
        );
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(
                <Source />,
                { createNodeMock: () => ({ measureInWindow: (callback: Parameters<ViewHost['measureInWindow']>[0]) =>
                    callback(scene.x, scene.y, scene.width, scene.height) }) },
            );
        });
        if (sendLayout) {
            await ReactTestRenderer.act(async () => {
                renderer.root.findAllByType(View).find(node => node.props.onLayout)?.props.onLayout({ nativeEvent: { layout: scene } });
            });
        }
    }

    function preventRemove(action: NavigationAction) {
        jest.mocked(usePreventRemove).mock.lastCall?.[1]({ data: { action } });
    }

    it('退回时重测头像，连续返回只播放一次且只重放一次原导航动作', async () => {
        await mount();
        await ReactTestRenderer.act(async () => finishes.shift()?.(true));
        const original = { ...goBack, [Symbol('visited')]: new Set(['work']) };
        await ReactTestRenderer.act(async () => { preventRemove(original); preventRemove(goBack); });
        expect(startAnimation.mock.calls.map(([to]) => to)).toEqual([1, 0]);
        expect(readAvatar).toHaveBeenCalledTimes(2);
        expect(navigation.dispatch).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => { finishes.shift()?.(true); preventRemove(goBack); });
        expect(navigation.dispatch).toHaveBeenCalledTimes(1);
        expect(navigation.dispatch.mock.calls[0][0]).toBe(original);
    });

    it('打开后开启减少动态效果，退出不再测量或播放动画', async () => {
        await mount();
        await ReactTestRenderer.act(async () => { finishes.shift()?.(true); changeMotion(true); });
        await ReactTestRenderer.act(async () => preventRemove(goBack));
        expect(readAvatar).toHaveBeenCalledTimes(1);
        expect(startAnimation).toHaveBeenCalledTimes(1);
        expect(navigation.dispatch).toHaveBeenCalledWith(goBack);
    });

    it('预先开启减少动态效果时直接进出', async () => {
        jest.spyOn(Reanimated, 'useReducedMotion').mockReturnValue(true);
        readMotion.mockResolvedValue(true);
        await mount();
        await ReactTestRenderer.act(async () => preventRemove(goBack));
        expect(readAvatar).not.toHaveBeenCalled();
        expect(startAnimation).not.toHaveBeenCalled();
        expect(navigation.dispatch).toHaveBeenCalledWith(goBack);
    });

    it('测量不可用时稳定显示，返回不等待动画', async () => {
        await mount(false);
        await ReactTestRenderer.act(async () => preventRemove(goBack));
        expect(startAnimation).not.toHaveBeenCalled();
        expect(navigation.dispatch).toHaveBeenCalledWith(goBack);
    });

    it('未收到布局时超时后显示，且能够直接返回', async () => {
        await mount(true, false);
        const clip = () => renderer.root.findAllByType(View).find(node => node.props.importantForAccessibility !== undefined);
        expect(clip()?.props.pointerEvents).toBe('none');
        await ReactTestRenderer.act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
        expect(clip()?.props.pointerEvents).toBe('auto');
        await ReactTestRenderer.act(async () => preventRemove(goBack));
        expect(startAnimation).not.toHaveBeenCalled();
        expect(navigation.dispatch).toHaveBeenCalledWith(goBack);
    });

    it('不拦截详情页的正常返回', async () => {
        navigation.isFocused.mockReturnValue(false);
        jest.mocked(useIsFocused).mockReturnValue(false);
        await mount();
        expect(jest.mocked(usePreventRemove).mock.lastCall?.[0]).toBe(false);
    });
});
