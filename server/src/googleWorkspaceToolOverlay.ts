import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

export async function prepareGoogleWorkspaceToolOverlay(root: string, chat: boolean): Promise<string> {
    return writeDshOverlay(root, 'managed-workspace-tools', [{ insert: [{
        id: 'lvtian-native-workspace-tools',
        name: fileURLToPath(new URL('./googleWorkspaceToolPlugin.js', import.meta.url)),
        config: { scheduled: true, chat },
    }] }], 'native_host_workspace_overlay_conflict');
}
