import { colors } from './theme';

export const chatSelectionColor = `${colors.primary}66`;

// The menu is anchored to the finger and constrained to the visible message list.
export function chatMenuPosition(x: number, y: number, width: number, height: number, menuWidth: number, menuHeight: number) {
    const gap = 12;
    const margin = 8;
    const above = y - gap - menuHeight;
    const below = y + gap;
    const preferAbove = above >= margin || (below + menuHeight > height - margin && y > height / 2);
    const clamp = (value: number, available: number) => Math.max(0, Math.min(Math.max(margin, value), available - margin));
    return { left: clamp(x - menuWidth / 2, width - menuWidth), top: clamp(preferAbove ? above : below, height - menuHeight) };
}
