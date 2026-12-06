import React, { createContext, useContext, useRef, type ComponentProps, type ComponentRef } from 'react';
import { Platform, Pressable, View, type GestureResponderEvent } from 'react-native';

export interface BubbleBody {
    id: string;
    rowKey: string;
    key: string;
    text: string;
    markdown: boolean;
    user: boolean;
}

export interface BubbleRect { left: number; top: number; width: number; height: number }
export interface BubbleActions {
    body: BubbleBody;
    open: (body: BubbleBody, x: number, y: number, rect?: BubbleRect) => void;
}

const BubblePress = createContext<((event: GestureResponderEvent) => void) | undefined>(undefined);
export const useBubblePress = () => useContext(BubblePress);

/** Links and image previews consume touches themselves. They share their bubble's menu target. */
export function ChatBubbleSurface({ actions, children, ...props }: ComponentProps<typeof View> & { actions?: BubbleActions }) {
    const ref = useRef<ComponentRef<typeof View>>(null);
    if (!actions) return <View {...props}>{children}</View>;
    const openAt = (x: number, y: number) => actions.open(actions.body, x, y, ref.current?.getBoundingClientRect?.());
    const longPress = (e: GestureResponderEvent) => openAt(e.nativeEvent.pageX, e.nativeEvent.pageY);
    return <Pressable {...props} ref={ref} accessible={false} onLongPress={longPress}
        onPointerDown={e => { if (e.nativeEvent.button === 2) openAt(e.nativeEvent.pageX, e.nativeEvent.pageY); }}
        {...(Platform.OS === 'web' ? { onContextMenu: (e: { preventDefault(): void; clientX: number; clientY: number }) => {
            e.preventDefault();
            openAt(e.clientX, e.clientY);
        } } : {})}>
        <BubblePress.Provider value={longPress}>{children}</BubblePress.Provider>
    </Pressable>;
}
