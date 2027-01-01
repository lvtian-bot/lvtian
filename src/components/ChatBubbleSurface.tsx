import React, { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ComponentProps, type ComponentRef } from 'react';
import { Platform, Pressable, View, type GestureResponderEvent } from 'react-native';
import { GestureDetector, usePanGesture, type PanGestureConfig } from 'react-native-gesture-handler';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { completedSwipe, horizontalGate, swipeActivation, swipeDistance } from '../hooks/useHorizontalAction';

export interface BubbleBody {
    id: string;
    rowKey: string;
    key: string;
    text: string;
    markdown: boolean;
    user: boolean;
    textInset?: number;
}

export interface BubbleRect { left: number; top: number; width: number; height: number }
export interface BubbleActions {
    body: BubbleBody;
    onQuote?: () => void;
    open: (body: BubbleBody, x: number, y: number, rect?: BubbleRect) => void;
}

const BubblePress = createContext<((event: GestureResponderEvent) => void) | undefined>(undefined);
export const useBubblePress = () => useContext(BubblePress);

const TextArea = createContext<React.RefObject<ComponentRef<typeof View> | null> | undefined>(undefined);

// The attachment preview stays visible in the original bubble during text selection.
export function ChatBubbleTextArea(props: ComponentProps<typeof View>) {
    return <View {...props} ref={useContext(TextArea)} collapsable={false} />;
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
// 混排气泡可从多个正文区域起滑，所有区域只移动同一个气泡。
const QuoteOffset = createContext<SharedValue<number> | null>(null);

function quoteOffset(dx: number) {
    'worklet';
    // 扣除识别手势前的距离，避免刚激活时跳动。超过引用距离后逐渐增加阻力。
    const extra = Math.max(0, dx - swipeDistance);
    return Math.max(0, Math.min(dx, swipeDistance) - swipeActivation) + extra / (1 + extra / 24);
}

export function SwipeToQuote({ onQuote, children }: React.PropsWithChildren<Pick<BubbleActions, 'onQuote'>>) {
    const offset = useContext(QuoteOffset)!;
    const start = useSharedValue({ x: 0, y: 0 });
    const latest = useRef(onQuote);
    useLayoutEffect(() => {
        latest.current = onQuote;
        return () => { latest.current = undefined; };
    }, [onQuote]);
    const quote = useCallback(() => latest.current?.(), []);
    const enabled = !!onQuote;
    const config = useMemo<PanGestureConfig>(() => {
        const move = ({ absoluteX }: { absoluteX: number }) => {
            'worklet';
            offset.value = quoteOffset(absoluteX - start.value.x);
        };
        return {
            ...horizontalGate('right'),
            enabled,
            // 采用屏幕坐标，避免气泡移动和 Android 激活时重置 translation 影响净位移。
            onBegin: ({ absoluteX, absoluteY }) => {
                'worklet';
                start.value = { x: absoluteX, y: absoluteY };
            },
            onActivate: move,
            onUpdate: move,
            onDeactivate: ({ absoluteX, absoluteY, canceled }) => {
                'worklet';
                const shouldQuote = !canceled && completedSwipe('right', absoluteX - start.value.x, absoluteY - start.value.y);
                offset.value = withTiming(0, { duration: 160, easing: Easing.out(Easing.cubic) }, finished => {
                    if (finished && shouldQuote) scheduleOnRN(quote);
                });
            },
        };
    }, [enabled, offset, quote, start]);
    const swipe = usePanGesture(config);
    return <GestureDetector gesture={swipe} touchAction="pan-y">{children}</GestureDetector>;
}

/** Links and image previews consume touches themselves. They share their bubble's menu target. */
export function ChatBubbleSurface({ actions, children, regionalSwipe, ...props }: ComponentProps<typeof View> & {
    actions?: BubbleActions;
    regionalSwipe?: boolean;
}) {
    const ref = useRef<ComponentRef<typeof View>>(null);
    const textArea = useRef<ComponentRef<typeof View>>(null);
    const offset = useSharedValue(0);
    const motion = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
    if (!actions) return <View {...props}>{children}</View>;
    const openAt = (x: number, y: number) => {
        const rect = ref.current?.getBoundingClientRect?.();
        const text = textArea.current?.getBoundingClientRect?.();
        const body = rect && text ? { ...actions.body, textInset: Math.max(0, text.top - rect.top - 12) } : actions.body;
        actions.open(body, x, y, rect);
    };
    const longPress = (e: GestureResponderEvent) => openAt(e.nativeEvent.pageX, e.nativeEvent.pageY);
    const bubble = <AnimatedPressable {...props} style={[props.style, motion]} ref={ref} accessible={false} onLongPress={longPress}
        onPointerDown={e => { if (e.nativeEvent.button === 2) openAt(e.nativeEvent.pageX, e.nativeEvent.pageY); }}
        {...(Platform.OS === 'web' ? { onContextMenu: (e: { preventDefault(): void; clientX: number; clientY: number }) => {
            e.preventDefault();
            openAt(e.clientX, e.clientY);
        } } : {})}>
        <BubblePress.Provider value={longPress}><TextArea.Provider value={textArea}>{children}</TextArea.Provider></BubblePress.Provider>
    </AnimatedPressable>;
    return (
        <QuoteOffset.Provider value={offset}>
            {regionalSwipe ? bubble : <SwipeToQuote onQuote={actions.onQuote}>{bubble}</SwipeToQuote>}
        </QuoteOffset.Provider>
    );
}
