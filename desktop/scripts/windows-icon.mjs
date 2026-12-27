import { PNG } from 'pngjs';

// 只改变四角的透明度，保留原图的颜色、大小和已有透明区域。
export function windowsIcon(source) {
    const image = PNG.sync.read(source);
    const { width, height, data } = image;
    if (width !== height || width < 256) throw new Error('Windows 图标需要至少 256 像素的正方形原图');
    const radius = width * 0.27;
    const samples = 4;
    for (let y = 0; y < radius; y++) {
        for (let x = 0; x < radius; x++) {
            // 只对圆弧边缘做 4 × 4 子像素采样，四角共用同一覆盖率。
            const distance = Math.hypot(radius - x, radius - y);
            if (distance <= radius) break;
            let covered = 0;
            if (distance < radius + Math.SQRT2) {
                for (let j = 0; j < samples; j++) {
                    for (let i = 0; i < samples; i++) {
                        const dx = radius - x - (i + 0.5) / samples;
                        const dy = radius - y - (j + 0.5) / samples;
                        if (dx * dx + dy * dy <= radius * radius) covered++;
                    }
                }
            }
            for (const row of [y, height - 1 - y]) {
                for (const col of [x, width - 1 - x]) {
                    const alpha = (row * width + col) * 4 + 3;
                    data[alpha] = Math.round(data[alpha] * covered / (samples * samples));
                }
            }
        }
    }
    return PNG.sync.write(image);
}
