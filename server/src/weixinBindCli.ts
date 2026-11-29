import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWeixinBinding, privateWeixinDir, saveNewWeixinBinding } from './weixinBinding.js';
import { ILINK_ORIGIN, WeixinIlink, weixinOrigin } from './weixinIlink.js';

async function bind(): Promise<void> {
    const [configuredDir, ...workspaceRoots] = process.argv.slice(2);
    if (!configuredDir || !workspaceRoots.length || !process.stdin.isTTY) {
        console.error('Usage: npm run weixin:bind -- /absolute/private/dir /absolute/lvtian/workspace');
        process.exitCode = 1;
        return;
    }
    const dir = privateWeixinDir(configuredDir, [os.homedir(), ...workspaceRoots]);
    try {
        fs.lstatSync(path.join(dir, 'binding.json'));
        console.error('This directory already has a WeChat binding. Choose a new directory to bind another account.');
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
    console.log('Scan with your own WeChat account and confirm on your phone.');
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
                console.log('WeChat binding saved. Set LVTIAN_WEIXIN_DIR on the Lvtian service and restart it.');
                return;
            }
            if (result.status === 'expired' || result.status === 'verify_code_blocked' || result.status === 'binded_redirect') break;
            if (result.status === 'scaned_but_redirect' && typeof result.redirect_host === 'string') {
                origin = weixinOrigin(`https://${result.redirect_host}`);
            }
            if (result.status === 'scaned') pin = undefined;
            if (typeof result.status === 'string' && result.status.includes('need_verifycode')) {
                do {
                    pin = (await terminal.question('Enter the verification digits shown on your phone: ')).trim();
                } while (!/^\d{1,12}$/.test(pin));
            }
            await delay(750);
        }
    } finally {
        terminal.close();
    }
    console.error('WeChat did not issue a binding. Check your phone and start again with a new QR code.');
    process.exitCode = 1;
}

bind().catch(() => {
    console.error('WeChat binding failed. Check the network and the private directory permissions.');
    process.exitCode = 1;
});
