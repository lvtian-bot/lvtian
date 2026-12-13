import { completedSwipe, horizontalGate } from '../src/hooks/useHorizontalAction';

describe.each(['left', 'right'] as const)('%s 列表快捷手势', direction => {
    const sign = direction === 'right' ? 1 : -1;
    const gate = horizontalGate(direction);

    it('激活前竖向和反向先退出，横向门槛至少是纵向的两倍', () => {
        expect(gate.maxPointers).toBe(1);
        expect(gate.failOffsetY).toEqual([-8, 8]);
        expect(gate.activeOffsetX * sign).toBeGreaterThanOrEqual(2 * gate.failOffsetY[1]);
        expect(gate.failOffsetX * sign).toBeLessThan(0);
    });

    it('松手仍须有明确的净位移，斜滑、回摆和反向均不执行', () => {
        expect(completedSwipe(direction, sign * 35, 0)).toBe(false);
        expect(completedSwipe(direction, sign * 36, -18)).toBe(true);
        expect(completedSwipe(direction, sign * 36, 19)).toBe(false);
        expect(completedSwipe(direction, sign * 130, -140)).toBe(false);
        expect(completedSwipe(direction, -sign * 100, 0)).toBe(false);
    });
});
