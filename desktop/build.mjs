import { build } from 'vite';
import { readFile, writeFile } from 'node:fs/promises';
import { windowsIcon } from './scripts/windows-icon.mjs';
import { createRequire, isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const fromDesktop = createRequire(import.meta.url);
const common = { root, configFile: false, publicDir: false };
for (const name of ['main', 'preload']) {
    await build({
        ...common,
        resolve: { dedupe: ['@noble/ed25519', '@noble/hashes'], alias: { 'expo-crypto': resolve(root, 'src/random.ts') } },
        build: {
            target: 'node24', emptyOutDir: name === 'main',
            lib: { entry: resolve(root, 'src', name + '.ts'), formats: ['cjs'], fileName: () => name + '.cjs' },
            rolldownOptions: { external: id => id === 'electron' || id === 'electron-updater' || isBuiltin(id) },
        },
    });
}
const source = await readFile(resolve(root, '../assets/icon.png'));
await writeFile(resolve(root, 'dist/icon.png'), windowsIcon(source));
await build({
    ...common,
    base: './',
    // React Native Web 的 Animated 停止动画时通过 global 取消下一帧。
    define: { 'global.cancelAnimationFrame': 'globalThis.cancelAnimationFrame' },
    resolve: {
        dedupe: ['react', 'react-dom', 'i18next', 'react-i18next'],
        alias: [
            { find: /^react-native$/, replacement: fromDesktop.resolve('react-native-web') },
            { find: /^@expo\/vector-icons\/(MaterialIcons|MaterialCommunityIcons)$/, replacement: resolve(root, 'src/$1.tsx') },
            { find: './useSettingsFont', replacement: resolve(root, 'src/useSettingsFont.ts') },
        ],
    },
    build: {
        target: 'chrome140', emptyOutDir: false,
        rolldownOptions: {
            onwarn(warning, warn) {
                // 本地窗口没有服务端组件，React Native Web 的客户端指令无需传递。
                if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('use client')) return;
                warn(warning);
            },
        },
    },
});
