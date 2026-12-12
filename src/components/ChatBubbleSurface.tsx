import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, type ComponentProps, type ComponentRef } from 'react';
import { Platform, Pressable, View, type GestureResponderEvent } from 'react-native';
import { GestureDetector, usePanGesture, type PanGestureConfig } from 'react-native-gesture-handler';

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

function SwipeToQuote({ onQuote, children }: React.PropsWithChildren<Pick<BubbleActions, 'onQuote'>>) {
    // 聊天流式更新时只替换回调，避免给每个可见气泡反复注册手势配置。
    const quote = useRef(onQuote);
    useLayoutEffect(() => { quote.current = onQuote; }, [onQuote]);
    const enabled = !!onQuote;
    const start = useRef({ x: 0, y: 0 });
    const config = useMemo<PanGestureConfig>(() => ({
        enabled,
        disableReanimated: true,
        maxPointers: 1,
        // 给列表纵向滚动和原生表格、代码块横向滚动优先接管的空间。
        activeOffsetX: 24,
        failOffsetX: -10,
        failOffsetY: [-12, 12],
        // Android 激活平移手势时会重置 translation，按起点到松手的净位移判断。
        onBegin: ({ absoluteX, absoluteY }) => { start.current = { x: absoluteX, y: absoluteY }; },
        onDeactivate: ({ absoluteX, absoluteY, canceled }) => {
            const dx = absoluteX - start.current.x;
            const dy = absoluteY - start.current.y;
            if (!canceled && dx >= 36 && dx >= 2 * Math.abs(dy)) quote.current?.();
        },
    }), [enabled]);
    const swipe = usePanGesture(config);
    return <GestureDetector gesture={swipe} touchAction="pan-y">{children}</GestureDetector>;
}

/** Links and image previews consume touches themselves. They share their bubble's menu target. */
export function ChatBubbleSurface({ actions, children, ...props }: ComponentProps<typeof View> & { actions?: BubbleActions }) {
    const ref = useRef<ComponentRef<typeof View>>(null);
    const textArea = useRef<ComponentRef<typeof View>>(null);
    if (!actions) return <View {...props}>{children}</View>;
    const openAt = (x: number, y: number) => {
        const rect = ref.current?.getBoundingClientRect?.();
        const text = textArea.current?.getBoundingClientRect?.();
        const body = rect && text ? { ...actions.body, textInset: Math.max(0, text.top - rect.top - 12) } : actions.body;
        actions.open(body, x, y, rect);
    };
    const longPress = (e: GestureResponderEvent) => openAt(e.nativeEvent.pageX, e.nativeEvent.pageY);
    const bubble = <Pressable {...props} ref={ref} accessible={false} onLongPress={longPress}
        onPointerDown={e => { if (e.nativeEvent.button === 2) openAt(e.nativeEvent.pageX, e.nativeEvent.pageY); }}
        {...(Platform.OS === 'web' ? { onContextMenu: (e: { preventDefault(): void; clientX: number; clientY: number }) => {
            e.preventDefault();
            openAt(e.clientX, e.clientY);
        } } : {})}>
        <BubblePress.Provider value={longPress}><TextArea.Provider value={textArea}>{children}</TextArea.Provider></BubblePress.Provider>
    </Pressable>;
    return <SwipeToQuote onQuote={actions.onQuote}>{bubble}</SwipeToQuote>;
}
