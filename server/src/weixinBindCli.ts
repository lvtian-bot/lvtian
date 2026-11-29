import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createInstance } from 'i18next';
import { parseWeixinBinding, privateWeixinDir, saveNewWeixinBinding } from './weixinBinding.js';
import { ILINK_ORIGIN, WeixinIlink, weixinOrigin } from './weixinIlink.js';

const resources = {
    en: { translation: {
        usage: 'Usage: npm run weixin:bind -- /absolute/private/dir /absolute/lvtian/workspace',
        alreadyBound: 'This directory already has a WeChat binding. Choose a new directory to bind another account.',
        scan: 'Scan with your own WeChat account and confirm on your phone.',
        saved: 'WeChat binding saved. Set LVTIAN_WEIXIN_DIR on the Lvtian service and restart it.',
        pin: 'Enter the verification digits shown on your phone: ',
        incomplete: 'WeChat did not issue a binding. Check your phone and start again with a new QR code.',
        failed: 'WeChat binding failed. Check the network and the private directory permissions.',
    } },
    zh: { translation: {
        usage: '用法：npm run weixin:bind -- /私有目录的绝对路径 /绿天工作区的绝对路径',
        alreadyBound: '此目录已有微信绑定。换绑时请使用新的目录。',
        scan: '请用本人的微信扫码，并在手机上确认。',
        saved: '已保存微信绑定。请在绿天服务中配置 LVTIAN_WEIXIN_DIR 并重启。',
        pin: '请输入手机上显示的验证码：',
        incomplete: '微信未完成绑定。请检查手机上的提示，再重新获取二维码。',
        failed: '微信绑定失败。请检查网络连接和私有目录权限。',
    } },
};
const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
const language = /^zh(?:$|[-_.@])/i.test(locale) ? 'zh' : 'en';
const i18n = createInstance();
await i18n.init({ resources, lng: language, fallbackLng: 'en', initAsync: false });

async function bind(): Promise<void> {
    const [configuredDir, ...workspaceRoots] = process.argv.slice(2);
    if (!configuredDir || !workspaceRoots.length || !process.stdin.isTTY) {
        console.error(i18n.t('usage'));
        process.exitCode = 1;
        return;
    }
    const dir = privateWeixinDir(configuredDir, [os.homedir(), ...workspaceRoots]);
    try {
        fs.lstatSync(path.join(dir, 'binding.json'));
        console.error(i18n.t('alreadyBound'));
        process.exitCode = 1;
        return;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const api = new WeixinIlink();
    const qr = await api.getQrCode();
    if (typeof qr.qrcode !== 'string' || typeof qr.qrcode_img_content !== 'string'
        || !qr.qrcode || !qr.qrcode_img_content) throw new Error('Invalid QR response');
    const qrTerminal = createRequire(import.meta.url)('qrcode-terminal') as {
        generate(content: string, options: { small: boolean }): void;
    };
    qrTerminal.generate(qr.qrcode_img_content, { small: true });
    console.log(i18n.t('scan'));
    let origin = ILINK_ORIGIN;
    let pin: string | undefined;
    const deadline = Date.now() + 5 * 60_000;
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        while (Date.now() < deadline) {
            const result = await api.getQrStatus(origin, qr.qrcode, pin).catch(() => ({ status: 'wait' }) as Record<string, unknown>);
            if (result.status === 'confirmed') {
                const binding = parseWeixinBinding({
                    id: randomUUID(), token: result.bot_token, botId: result.ilink_bot_id, ownerId: result.ilink_user_id,
                    origin: result.baseurl || origin,
                });
                saveNewWeixinBinding(dir, binding);
                console.log(i18n.t('saved'));
                return;
            }
            if (result.status === 'expired' || result.status === 'verify_code_blocked' || result.status === 'binded_redirect') break;
            if (result.status === 'scaned_but_redirect' && typeof result.redirect_host === 'string') {
                origin = weixinOrigin(`https://${result.redirect_host}`);
            }
            if (result.status === 'scaned') pin = undefined;
            if (typeof result.status === 'string' && result.status.includes('need_verifycode')) {
                do {
                    pin = (await terminal.question(i18n.t('pin'))).trim();
                } while (!/^\d{1,12}$/.test(pin));
            }
            await delay(750);
        }
    } finally {
        terminal.close();
    }
    console.error(i18n.t('incomplete'));
    process.exitCode = 1;
}

bind().catch(() => {
    console.error(i18n.t('failed'));
    process.exitCode = 1;
});
