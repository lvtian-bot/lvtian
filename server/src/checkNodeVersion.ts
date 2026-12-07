// Runs before production dependencies are installed, using the service's Node binary.
import { readFileSync } from 'node:fs';

const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    engines: { node: string };
};
const [major, minor, patch] = process.versions.node.split('.').map(Number);
const supported = !process.version.includes('-') && (
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) || major > 26
);
if (!supported) {
    const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
    const runtime = `${process.version} (${process.execPath})`;
    console.error(/^zh($|[-_.@])/i.test(locale)
        ? `需要 Node.js ${engines.node}，当前服务使用 ${runtime}`
        : `Node.js ${engines.node} required. Service runtime: ${runtime}`);
    process.exitCode = 1;
}
