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
                .filter(name => name.startsWith('lvtian_google_')).sort();
            if (names.length === 0) { yield* say('workspace tools hidden'); return; }
            if (names.join(',') !== 'lvtian_google_calendar,lvtian_google_drive,lvtian_google_gmail,lvtian_google_tasks') {
                throw new Error('expected all four Workspace tools');
            }
            const seen = JSON.stringify(request.messages);
            const key = ['heartbeat', 'calendar', 'drive'].find(kind => seen.includes('fixture:' + kind));
            if (!key) throw new Error('unknown Workspace fixture');
            const count = invoked.get(key) ?? 0;
            if (count >= 1) {
                if (key === 'heartbeat') yield* say(seen.includes('unread_messages') && seen.includes('fixture-safe-subject') && !seen.includes('fixture-private-snippet')
                    ? 'heartbeat probe finished' : 'heartbeat projection incorrect');
                else if (key === 'calendar') yield* say(seen.includes('fixture-calendar-created') ? 'scheduled calendar write finished' : 'calendar result missing');
                else yield* say(seen.includes('fixture-drive-read') ? 'scheduled drive read finished' : 'drive result missing');
                return;
            }
            invoked.set(key, count + 1);
            const [product, input] = {
                heartbeat: ['gmail', { action: 'search_threads' }],
                calendar: ['calendar', { action: 'create_event', arguments: { summary: 'Fixture event' } }],
                drive: ['drive', { action: 'get_file_metadata', arguments: { fileId: 'fixture-id' } }],
            }[key];
            const args = JSON.stringify(input);
            const block = { type: 'tool-call', id: `fixture-workspace-${count}`, name: `lvtian_google_${product}`, arguments: args };
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: args };
            yield { type: 'block-end', index: 0, block };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
        }
    }
    ctx.llm.registerAdapter(['local-heartbeat-fixture'], new LocalAdapter());
}
