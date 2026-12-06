import React, { createContext, useContext, useMemo, type ComponentProps } from 'react';
import type { FlatListProps } from 'react-native';
import Animated, {
    Easing,
    useSharedValue,
    withTiming,
    type LayoutAnimationFunction,
    type SharedValue,
} from 'react-native-reanimated';
import type { ChatTimelineMessage } from '../utils/chatTimeline';

export const CHAT_SEND_SLIDE_MS = 250;
const slideTiming = {
    duration: CHAT_SEND_SLIDE_MS,
    easing: Easing.bezier(0.19919472913616398, 0.010644531250000006, 0.27920937042459737, 0.91025390625),
};

export interface ChatComposerShift {
    batch: number;
    amount: number;
}

export interface ChatSendSlideContextValue {
    slides: ReadonlyMap<string, 'measuring' | 'sliding'>;
    composerShift?: SharedValue<ChatComposerShift>;
}

const EMPTY_SLIDES: ReadonlyMap<string, 'measuring' | 'sliding'> = new Map();

export const ChatSendSlideContext = createContext<ChatSendSlideContextValue>({ slides: EMPTY_SLIDES });

function createCellLayoutAnimations(
    composerShift: SharedValue<ChatComposerShift> | undefined,
    appliedBatch: SharedValue<number>,
): { moveCell: LayoutAnimationFunction; slideInCell: LayoutAnimationFunction } {
    const moveCell: LayoutAnimationFunction = (layout) => {
        'worklet';
        const shift = composerShift ? composerShift.value : undefined;
        const delta = shift && shift.batch > appliedBatch.value ? shift.amount : 0;
        if (shift && shift.batch > appliedBatch.value) appliedBatch.value = shift.batch;
        return {
            initialValues: { originY: layout.currentOriginY + delta, height: layout.targetHeight },
            animations: { originY: withTiming(layout.targetOriginY, slideTiming) },
        };
    };

    const slideInCell: LayoutAnimationFunction = (layout) => {
        'worklet';
        const shift = composerShift ? composerShift.value : undefined;
        const delta = shift && shift.batch > appliedBatch.value ? shift.amount : 0;
        if (shift && shift.batch > appliedBatch.value) appliedBatch.value = shift.batch;
        // The list's native axis is inverted. Starting one row earlier puts the
        // fully sized bubble below its destination on screen; adding delta compensates composer collapse.
        const initialOriginY = (layout.currentHeight > 0 || layout.targetHeight <= 0)
            ? layout.currentOriginY + delta
            : layout.targetOriginY + delta - layout.targetHeight;
        return {
            initialValues: { originY: initialOriginY, height: layout.targetHeight },
            animations: { originY: withTiming(layout.targetOriginY, slideTiming) },
        };
    };

    return { moveCell, slideInCell };
}

type ChatMessageCellProps = ComponentProps<NonNullable<FlatListProps<ChatTimelineMessage>['CellRendererComponent']>>;

export function ChatMessageCell({ item, children, style, onLayout, onFocusCapture }: ChatMessageCellProps) {
    const { slides, composerShift } = useContext(ChatSendSlideContext);
    const appliedBatch = useSharedValue(0);
    const { moveCell, slideInCell } = useMemo(
        () => createCellLayoutAnimations(composerShift, appliedBatch),
        [composerShift, appliedBatch],
    );
    const layout = slides.size === 0 ? undefined : slides.has(item.id) ? slideInCell : moveCell;
    return <Animated.View collapsable={false} style={style} onLayout={onLayout}
        onFocusCapture={onFocusCapture} layout={layout}>
        {children}
    </Animated.View>;
}
