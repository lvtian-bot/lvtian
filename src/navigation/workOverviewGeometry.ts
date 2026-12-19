export interface WindowRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface OverviewClip {
    left: number;
    top: number;
    right: number;
    bottom: number;
    radius: number;
}

export function getAvatarClip(avatar: WindowRect | null, scene: WindowRect | null): OverviewClip | null {
    const valid = (rect: WindowRect | null): rect is WindowRect => !!rect
        && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
    if (!valid(avatar) || !valid(scene) || Math.abs(avatar.width - avatar.height) > 1) return null;

    const left = avatar.x - scene.x;
    const top = avatar.y - scene.y;
    const right = scene.width - left - avatar.width;
    const bottom = scene.height - top - avatar.height;
    if (Math.min(left, top, right, bottom) < 0) return null;
    return { left, top, right, bottom, radius: Math.min(avatar.width, avatar.height) / 2 };
}

export function getOverviewClip(anchor: OverviewClip | null, progress: number) {
    'worklet';
    const remaining = 1 - progress;
    return {
        left: (anchor?.left ?? 0) * remaining,
        top: (anchor?.top ?? 0) * remaining,
        right: (anchor?.right ?? 0) * remaining,
        bottom: (anchor?.bottom ?? 0) * remaining,
        radius: (anchor?.radius ?? 0) * remaining,
    };
}

export function isOverviewBackAction(action: { type: string; target?: string; payload?: object }, stackKey: string) {
    return (!action.target || action.target === stackKey) && (action.type === 'GO_BACK'
        || (action.type === 'POP' && (action.payload as { count?: number } | undefined)?.count === 1));
}
