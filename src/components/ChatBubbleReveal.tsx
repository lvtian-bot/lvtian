import React, { useRef, type ReactNode } from 'react';
import { StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';

interface ChatBubbleRevealProps {
    children: ReactNode;
    dateSeparator?: ReactNode;
    style: StyleProp<ViewStyle>;
    entrancePending?: boolean;
    onEntranceReady?: () => void;
    onRowLayout?: (event: LayoutChangeEvent) => void;
    onBodyLayout?: (event: LayoutChangeEvent) => void;
}

/** 仅本机发送的新行等待一次布局，以便和输入区回缩同步滑入。历史消息直接参与排版。 */
export function ChatBubbleReveal({ children, dateSeparator, style, entrancePending = false, onEntranceReady, onRowLayout, onBodyLayout }: ChatBubbleRevealProps) {
    const signaled = useRef(false);
    return (
        <View collapsable={false} onLayout={onRowLayout} style={entrancePending && styles.measuringEntrance}
            pointerEvents={entrancePending ? 'none' : 'auto'} accessibilityElementsHidden={entrancePending}
            importantForAccessibility={entrancePending ? 'no-hide-descendants' : 'auto'}>
            {dateSeparator}
            <View style={style} onLayout={(onBodyLayout || (entrancePending && onEntranceReady)) ? event => {
                onBodyLayout?.(event);
                if (!entrancePending || !onEntranceReady || signaled.current || event.nativeEvent.layout.height <= 0) return;
                signaled.current = true;
                onEntranceReady();
            } : undefined}>
                {children}
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    // 让内部消息按真实高度排版，同时在滑入前不挤动旧消息。
    measuringEntrance: { height: 0, overflow: 'scroll', opacity: 0 },
});
