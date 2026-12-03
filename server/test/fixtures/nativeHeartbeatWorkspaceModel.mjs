import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

function* say(text) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
}

export function apply(ctx) {
    const invoked = new Map();
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(request) {
            const names = (request.tools ?? []).map(tool => tool.name)
                .filter(name => name.startsWith('lvtian_google_') || name === 'lvtian_wecom_calendar_sync').sort();
            if (names.length === 0) { yield* say('workspace tools hidden'); return; }
            const key = names.join(',');
            const count = invoked.get(key) ?? 0;
            const heartbeat = key === 'lvtian_google_calendar,lvtian_google_gmail,lvtian_google_tasks';
            const drive = key === 'lvtian_google_drive';
            const sync = key === 'lvtian_wecom_calendar_sync';
            if (!heartbeat && !drive && !sync) throw new Error(`unexpected fixture tools: ${key}`);
            if (count >= (sync ? 2 : 1)) {
                const seen = JSON.stringify(request.messages);
                if (heartbeat) yield* say(seen.includes('unread_messages') && seen.includes('fixture-safe-subject') && !seen.includes('fixture-private-snippet')
                    ? 'heartbeat probe finished' : 'heartbeat projection incorrect');
                else if (drive) yield* say(seen.includes('fixture-drive-read') ? 'granted drive read finished' : 'drive result missing');
                else yield* say(seen.includes('fixture-sync-result') && seen.includes('workspace_sync_already_attempted')
                    ? 'sync ran only once' : 'sync did not return expected results');
                return;
            }
            invoked.set(key, count + 1);
            const args = JSON.stringify(heartbeat ? { action: 'search_threads' }
                : drive ? { action: 'get_file_metadata', arguments: { fileId: 'fixture-id' } } : {});
            const block = { type: 'tool-call', id: `fixture-workspace-${count}`, name: heartbeat ? 'lvtian_google_gmail' : names[0], arguments: args };
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: args };
            yield { type: 'block-end', index: 0, block };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
        }
    }
    ctx.llm.registerAdapter(['local-heartbeat-fixture'], new LocalAdapter());
}
