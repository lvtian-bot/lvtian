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

export async function prepareGoogleWorkspaceToolOverlay(root: string, chat: boolean): Promise<string> {
    return writeDshOverlay(root, 'managed-workspace-tools', [{ insert: [{
        id: 'lvtian-native-workspace-tools',
        name: fileURLToPath(new URL('./googleWorkspaceToolPlugin.js', import.meta.url)),
        config: { scheduled: true, chat },
    }, googleWorkspaceSkillOverlayEntry()] }], 'native_host_workspace_overlay_conflict');
}
