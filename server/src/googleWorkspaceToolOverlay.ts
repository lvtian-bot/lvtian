import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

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
    return writeDshOverlay(path.join(dataDir, 'context'), 'acp-workspace-tools', [{ insert: [{
        id: 'lvtian-google-workspace-tools',
        name: fileURLToPath(new URL('./googleWorkspaceToolPlugin.js', import.meta.url)),
    }, googleWorkspaceSkillOverlayEntry()] }]);
}
