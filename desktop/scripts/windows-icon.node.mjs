import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PNG } from 'pngjs';
import config from '../electron-builder.cjs';
import { windowsIcon } from './windows-icon.mjs';

test('Windows 图标使用透明圆角，保留原图大小、颜色和中央内容', () => {
    assert.equal(config.win.icon, 'dist/icon.png');
    const source = readFileSync(new URL('../../assets/icon.png', import.meta.url));
    const original = PNG.sync.read(source);
    const { width, height, data } = PNG.sync.read(windowsIcon(source));
    assert.equal(width, original.width);
    assert.equal(height, original.height);
    let partial = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            const alpha = data[offset + 3];
            const radius = width * 0.27;
            const dx = Math.max(0, Math.abs(x + 0.5 - width / 2) - (width / 2 - radius));
            const dy = Math.max(0, Math.abs(y + 0.5 - height / 2) - (height / 2 - radius));
            const distance = Math.hypot(dx, dy);
            if (distance > radius + 1) assert.equal(alpha, 0);
            else if (distance < radius - 1) assert.equal(data.readUInt32BE(offset), original.data.readUInt32BE(offset));
            else if (alpha > 0 && alpha < 255) partial++;
        }
    }
    assert.ok(partial > 0, '圆弧边缘应有抗锯齿过渡');
});
