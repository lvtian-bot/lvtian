import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNativeWorkspaceReadGrants } from '../dist/nativeWorkspaceReadGrants.js';

test('native grants are explicit per service and exact session', () => {
    const grants = parseNativeWorkspaceReadGrants(JSON.stringify({ 'session-test': {
        gmail: ['search_threads'], calendar: ['list_events'], drive: ['get_file_metadata'], tasks: ['list_tasks'],
    } }));
    assert.deepEqual(grants['session-test'], {
        gmail: ['search_threads'], calendar: ['list_events'], drive: ['get_file_metadata'], tasks: ['list_tasks'],
    });
    assert.equal(grants['another-session'], undefined);
    assert.ok(Object.isFrozen(grants['session-test'].drive));
    assert.deepEqual(parseNativeWorkspaceReadGrants(undefined), {});
});

test('native general grants reject writes, wildcard, unsupported products and malformed values', () => {
    for (const data of [null, [], { session: {} }, { session: { drive: ['trash_file'] } },
        { session: { unknown: ['list'] } }, { session: { gmail: ['*'] } }, { session: { calendar: ['describe'] } },
        { session: { tasks: ['list_tasks', 'list_tasks'] } }]) {
        assert.throws(() => parseNativeWorkspaceReadGrants(JSON.stringify(data)), /native_workspace_invalid_read_grants/);
    }
});
