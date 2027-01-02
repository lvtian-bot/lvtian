import { Platform } from 'react-native';

export function getChatListEndOffset(
    contentHeight: number,
    viewportHeight: number,
    bottomInset: number,
): number {
    return Math.max(0, contentHeight - viewportHeight + bottomInset);
}

export function getInvertedChatScrollTarget(topInset = 0, platform: string = Platform.OS): number {
    if (platform === 'android') {
        return 0;
    }
    const inset = Math.max(0, topInset);
    return inset === 0 ? 0 : -inset;
}

export function getInvertedDistanceFromBottom(offsetY: number, topInset = 0, platform: string = Platform.OS): number {
    if (platform === 'android') {
        return Math.max(0, offsetY);
    }
    return offsetY + Math.max(0, topInset);
}

// 回底箭头和 Android 阅读位置共用手势判定，但触发距离不同。
function shouldTrackHistory(
    active: boolean,
    distance: number,
    isDragging: boolean,
    dragStartDistance: number,
    threshold: number,
): boolean {
    if (distance <= 32) return false;
    if (active) return true;
    return isDragging && distance > threshold && distance - dragStartDistance > threshold;
}

export function shouldKeepChatHistoryPosition(
    anchored: boolean,
    distance: number,
    isDragging: boolean,
    dragStartDistance: number,
): boolean {
    return shouldTrackHistory(anchored, distance, isDragging, dragStartDistance, 100);
}

export function shouldShowChatScrollBottom(
    visible: boolean,
    distance: number,
    isDragging: boolean,
    dragStartDistance: number,
): boolean {
    return shouldTrackHistory(visible, distance, isDragging, dragStartDistance, 200);
}
