import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

function* say(text) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
}

export function apply(ctx) {
    let invoked = false;
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(request) {
            const names = (request.tools ?? []).map(tool => tool.name).filter(name => name.startsWith('lvtian_google_')).sort();
            if (names.length === 0) { yield* say('workspace tools hidden'); return; }
            if (names.join(',') !== 'lvtian_google_calendar,lvtian_google_gmail,lvtian_google_tasks') {
                throw new Error(`unexpected fixture tools: ${names.join(',')}`);
            }
            if (invoked) {
                const seen = JSON.stringify(request.messages);
                yield* say(seen.includes('unread_messages') && seen.includes('fixture-safe-subject') && !seen.includes('fixture-private-snippet')
                    ? 'heartbeat probe finished' : 'heartbeat projection incorrect');
                return;
            }
            invoked = true;
            const args = JSON.stringify({ action: 'search_threads' });
            const block = { type: 'tool-call', id: 'fixture-heartbeat-call', name: 'lvtian_google_gmail', arguments: args };
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: args };
            yield { type: 'block-end', index: 0, block };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
        }
    }
    ctx.llm.registerAdapter(['local-heartbeat-fixture'], new LocalAdapter());
}
