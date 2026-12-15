import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

/** Register project extensions in the managed Web child without changing any user profile. */
export async function prepareAutonomousJobReplyOverlay(dataDir: string): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'autonomous-job-replies'), 'web-autonomous-job-reply', [{ insert: [{
        id: 'lvtian-autonomous-job-reply',
        name: fileURLToPath(new URL('./autonomousJobReplyPlugin.js', import.meta.url)),
    }, {
        id: 'lvtian-chat-supplements',
        name: fileURLToPath(new URL('./chatSupplementPlugin.js', import.meta.url)),
    }, {
        id: 'lvtian-work-record-title',
        name: fileURLToPath(new URL('./workRecordTitle.js', import.meta.url)),
    }, {
        id: 'lvtian-context-summary',
        name: fileURLToPath(new URL('./contextSummaryModel.js', import.meta.url)),
    }, {
        id: 'lvtian-chat-catalog',
        name: fileURLToPath(new URL('./chatCatalog.js', import.meta.url)),
    }] }], 'autonomous_job_reply_overlay_conflict');
}
