import React, { createContext, useContext, useRef, type ComponentProps, type ComponentRef } from 'react';
import { Platform, Pressable, View, type GestureResponderEvent } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useHorizontalAction } from '../hooks/useHorizontalAction';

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

export function SwipeToQuote({ onQuote, children }: React.PropsWithChildren<Pick<BubbleActions, 'onQuote'>>) {
    const swipe = useHorizontalAction('right', onQuote);
    return <GestureDetector gesture={swipe} touchAction="pan-y">{children}</GestureDetector>;
}

/** Links and image previews consume touches themselves. They share their bubble's menu target. */
export function ChatBubbleSurface({ actions, children, regionalSwipe, ...props }: ComponentProps<typeof View> & {
    actions?: BubbleActions;
    regionalSwipe?: boolean;
}) {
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
    return regionalSwipe ? bubble : <SwipeToQuote onQuote={actions.onQuote}>{bubble}</SwipeToQuote>;
}
