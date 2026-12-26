import { notificationSample } from '../src/services/notificationData';

const sample = {
    key: 'private-notification-key', appName: '日历', packageName: 'test.calendar',
    timestamp: 1000, title: '日程', text: '开会', bigText: '十点开会', extras: { extra: true },
};

test('只提取选中应用在选中后发布的通知，排除绿天自身和常见凭据提醒', () => {
    expect(notificationSample(sample, undefined)).toBeUndefined();
    expect(notificationSample(sample, 1001)).toBeUndefined();
    expect(notificationSample({ ...sample, packageName: 'com.lvtian' }, 500)).toBeUndefined();
    expect(notificationSample({ ...sample, title: '验证码' }, 500)).toBeUndefined();
    expect(notificationSample({ ...sample, bigText: 'Your verification code' }, 500)).toBeUndefined();
});

test('相同通知由多个通道到达可去重，同一个系统通知键的更新保留，剔除系统附带字段', () => {
    const clean = notificationSample(sample, 1000);
    expect(clean).toEqual({ appName: '日历', packageName: 'test.calendar', capturedAt: 1000,
        keyHash: expect.stringMatching(/^[a-f0-9]{64}$/), title: '日程', text: '十点开会' });
    expect(notificationSample(sample, 1000)).toEqual(clean);
    expect(notificationSample({ ...sample, bigText: '改为下午' }, 1000)?.keyHash).not.toBe(clean?.keyHash);
});
