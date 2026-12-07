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
    console.error(`Node.js ${engines.node} required. Service runtime: ${process.version} (${process.execPath})`);
    process.exitCode = 1;
}
