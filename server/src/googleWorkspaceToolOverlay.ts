import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import yaml from 'yaml';

export function googleWorkspaceSkillOverlayEntry() {
    return {
        id: 'lvtian-google-workspace-skill',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: {
            providerName: 'lvtian-google-workspace', includeDefaultRoots: false, watch: false,
            bundledSkillDir: fileURLToPath(new URL('../skills', import.meta.url)),
        },
    };
}

export async function prepareGoogleWorkspaceToolOverlay(dataDir: string): Promise<string> {
    const content = yaml.stringify([{ insert: [{
        id: 'lvtian-google-workspace-tools',
        name: fileURLToPath(new URL('./googleWorkspaceToolPlugin.js', import.meta.url)),
    }, googleWorkspaceSkillOverlayEntry()] }]);
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
    const root = path.join(dataDir, 'context');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const target = path.join(root, `acp-workspace-tools-${digest}.patch.yml`);
    try {
        await writeFile(target, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await readFile(target, 'utf8') !== content) throw error;
    }
    return target;
}
