import { locationDelayMs } from '../src/services/locationSchedule';

const minute = 60_000;
const hour = 60 * minute;
const at = (hours: number, minutes = 0) => new Date(2026, 11, 26, hours, minutes).getTime();

describe('Android 位置采集间隔', () => {
    test('夜间前台照常采集，反复切回前台不重复定位', () => {
        expect(locationDelayMs(at(0), null, true)).toBe(0);
        expect(locationDelayMs(at(0, 2), at(-1, 55), true)).toBe(3 * minute);
        expect(locationDelayMs(at(0, 5), at(-1, 55), true)).toBe(0);
        expect(locationDelayMs(at(7, 59), at(6), true)).toBe(0);
    });

    test('夜间仅暂停后台，午夜包含在内，早上八点解除限制', () => {
        expect(locationDelayMs(at(23, 59), null, false)).toBe(0);
        expect(locationDelayMs(at(0), null, false)).toBe(8 * hour);
        expect(locationDelayMs(at(7, 59), at(-2), false)).toBe(minute);
        expect(locationDelayMs(at(8), at(-2), false)).toBe(0);
    });

    test('后台重新计算四小时间隔，预计采集时间跨入夜间时延至次日八点', () => {
        expect(locationDelayMs(at(12), at(11, 55), false)).toBe(4 * hour - 5 * minute);
        expect(locationDelayMs(at(16), at(12), false)).toBe(0);
        expect(locationDelayMs(at(21), at(20), false)).toBe(11 * hour);
        expect(locationDelayMs(at(8), at(7, 30), false)).toBe(3.5 * hour);
    });

    test('系统时间回拨不永久阻塞，也不绕过夜间限制', () => {
        expect(locationDelayMs(at(9), at(12), false)).toBe(0);
        expect(locationDelayMs(at(1), at(12), false)).toBe(7 * hour);
    });
});
