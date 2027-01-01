import { useLayoutEffect, useMemo, useRef } from 'react';
import { usePanGesture, type PanGestureConfig } from 'react-native-gesture-handler';

export type SwipeDirection = 'left' | 'right';

export const swipeActivation = 16;
export const swipeTolerance = 8;
export const swipeDistance = 36;

// 列表中的快捷操作只允许向指定方向起滑。原生识别器在激活前判失败，
// 竖滑或反向越界后，直到下一次按下都不能重新加入竞争。
export function horizontalGate(direction: SwipeDirection) {
    const sign = direction === 'right' ? 1 : -1;
    return {
        maxPointers: 1,
        activeOffsetX: sign * swipeActivation,
        failOffsetX: -sign * swipeTolerance,
        failOffsetY: [-swipeTolerance, swipeTolerance] as [number, number],
    };
}

export function completedSwipe(direction: SwipeDirection, dx: number, dy: number) {
    'worklet';
    const distance = direction === 'right' ? dx : -dx;
    return distance >= swipeDistance && distance >= 2 * Math.abs(dy);
}

export function useHorizontalAction(direction: SwipeDirection, action?: () => void,
    { hitSlop, requireToFail }: Pick<PanGestureConfig, 'hitSlop' | 'requireToFail'> = {}) {
    const latest = useRef(action);
    useLayoutEffect(() => { latest.current = action; }, [action]);
    const enabled = !!action;
    const start = useRef({ x: 0, y: 0 });
    const config = useMemo<PanGestureConfig>(() => ({
        ...horizontalGate(direction),
        enabled,
        hitSlop,
        requireToFail,
        disableReanimated: true,
        // Android 激活平移时会重置 translation，使用起点到松手的净位移。
        onBegin: ({ absoluteX, absoluteY }) => { start.current = { x: absoluteX, y: absoluteY }; },
        onDeactivate: ({ absoluteX, absoluteY, canceled }) => {
            if (!canceled && completedSwipe(direction, absoluteX - start.current.x, absoluteY - start.current.y)) {
                latest.current?.();
            }
        },
    }), [direction, enabled, hitSlop, requireToFail]);
    return usePanGesture(config);
}
