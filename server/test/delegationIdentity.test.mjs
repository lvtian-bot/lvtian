import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDelegationIdentity, trustedDelegate } from '../dist/delegationIdentity.js';
import { CHAT_PRESET, INDEPENDENT_PRESET } from '../dist/webChatPreset.js';

const descriptor = { type: 'subagent/descriptor', data: { provider: 'spawn', mode: 'continuable' } };
const marker = { type: 'plugin:lvtian/delegate', ignorable: true, data: { child: 'child', parent: 'root' } };

function fixture() {
    const handlers = {};
    const parent = { id: 'root', header: { agentPreset: CHAT_PRESET } };
    registerDelegationIdentity({ on(name, handler) { handlers[name] = handler; } }, session => session === parent);
    const execute = (name, next) => handlers['tools/execute']({ name, agent: { session: parent } }, next);
    async function child(events, { source = 'resume', inheritedEventCount = 0, ...header } = {}) {
        const session = {
            id: 'child', inheritedEventCount, seq: events.length,
            header: { origin: 'subagent', parentSession: 'root', agentPreset: CHAT_PRESET, ...header },
            readEvents: async (from, to) => events.slice(from, to),
        };
        await handlers['agent/created']({ agent: { session }, source });
        return !!trustedDelegate(session);
    }
    return { execute, child };
}

test('冷恢复不采信旧会话、祖先标记、错配身份或首轮后的补写', async () => {
    const { child } = fixture();
    assert.equal(await child([descriptor, marker]), true);
    assert.equal(await child([descriptor]), false);
    assert.equal(await child([marker, descriptor], { inheritedEventCount: 1 }), false);
    assert.equal(await child([descriptor, marker], { parentSession: 'other' }), false);
    assert.equal(await child([descriptor, { ...marker, data: { child: 'other', parent: 'root' } }]), false);
    assert.equal(await child([descriptor, { type: 'turn/start' }, marker]), false);
    assert.equal(await child([descriptor, marker], { agentPreset: INDEPENDENT_PRESET }), false);
    assert.equal(await child([descriptor, marker], { agentPreset: 'unknown' }), false);
    assert.equal(await child([descriptor, marker], { source: 'startup' }), false);
});

test('相同父会话的并发和嵌套调用不能借用普通委派入口', async () => {
    const { execute, child } = fixture();
    const create = () => child([descriptor], { source: 'startup' });
    const { promise, resolve } = Promise.withResolvers();
    const pending = execute('subagent', async () => {
        assert.equal(await execute('workflow', create), false);
        assert.equal(await child([descriptor], { source: 'startup', parentSession: 'other' }), false);
        await promise;
    });
    try {
        assert.equal(await create(), false);
        assert.equal(await execute('subagent_fork', create), false);
        assert.equal(await execute('lvtian_subagent_at', create), false);
    } finally {
        resolve();
        await pending;
    }
});
