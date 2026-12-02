import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const project = '9b2d91e1-6f12-4695-8d6c-c2ee5b45d459';
const runtimes = ['0.3.9-audio2', '0.3.9-audio3'];
const token = process.env.EXPO_TOKEN;
const digestToDelete = process.env.AUDIT_DIGEST;
assert(token, 'The repository EAS service credential is unavailable.');

// These queries and the receipt-based deletion follow the Expo EAS CLI operations.
async function graphql(operation, query, variables) {
    const response = await fetch('https://api.expo.dev/graphql', {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ operationName: operation, query, variables }),
        signal: AbortSignal.timeout(20000),
    });
    assert(response.ok, `${operation}: HTTP ${response.status}`);
    const body = await response.json();
    if (body.errors?.length) {
        const reason = body.errors.map(error => error.message).join(', ').replaceAll(token, '[REDACTED]');
        throw new Error(`${operation}: ${reason}`);
    }
    assert(body.data, `${operation}: missing response data`);
    return body.data;
}

const fields = 'id group platform createdAt runtime { version } branch { id name }';
const groupQuery = `query ViewUpdatesByGroup($groupId: ID!) { updatesByGroup(group: $groupId) { ${fields} } }`;

function canonicalMember(update) {
    const { id, group, platform, createdAt, runtime, branch } = update;
    assert(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(group), 'Invalid EAS group ID');
    assert(id && platform && createdAt && runtime?.version && branch?.id && branch?.name, 'Incomplete EAS update');
    return { id, group, platform, createdAt, runtime: runtime.version, branch: branch.name, branchId: branch.id };
}

async function members(group) {
    const { updatesByGroup } = await graphql('ViewUpdatesByGroup', groupQuery, { groupId: group });
    assert(Array.isArray(updatesByGroup) && updatesByGroup.length > 0, `EAS returned no members for group ${group}`);
    return updatesByGroup.map(canonicalMember).sort((a, b) => a.id.localeCompare(b.id));
}

async function inventory() {
    const query = `query ViewUpdateGroupsOnApp($appId: String!, $limit: Int!, $offset: Int!, $filter: UpdatesFilter) {
        app { byId(appId: $appId) { id slug ownerAccount { name }
            updateGroups(limit: $limit, offset: $offset, filter: $filter) { ${fields} }
        } }
    }`;
    const initial = new Map();
    const limit = 50;
    for (let offset = 0; ; offset += limit) {
        const { app } = await graphql('ViewUpdateGroupsOnApp', query, {
            appId: project, limit, offset, filter: { runtimeVersions: runtimes },
        });
        const { id, slug, ownerAccount, updateGroups } = app.byId;
        assert.deepEqual([id, slug, ownerAccount.name], [project, 'lvtian', 'czl314159']);
        assert(Array.isArray(updateGroups) && updateGroups.length <= limit, 'Invalid EAS update page');
        for (const entries of updateGroups) {
            const page = entries.map(canonicalMember);
            assert(page.length > 0 && page.every(row => row.group === page[0].group), 'Invalid EAS group');
            assert(page.some(row => runtimes.includes(row.runtime)), 'Unexpected EAS runtime in filter');
            assert(!initial.has(page[0].group), 'EAS pagination repeated a group');
            initial.set(page[0].group, page);
        }
        if (updateGroups.length < limit) break;
    }

    const groups = [];
    for (const group of [...initial.keys()].sort()) {
        const all = await members(group);
        const scope = initial.get(group);
        assert(all.every(row => row.group === group && scope.some(entry => entry.branchId === row.branchId)),
            `Unverified update group scope for ${group}`);
        assert(scope.every(entry => all.some(row => row.id === entry.id)), `Update group changed during inventory: ${group}`);
        groups.push({ group, all, eligible: all.every(row => runtimes.includes(row.runtime)) });
    }
    return groups;
}

async function deleteGroup(group) {
    const { update } = await graphql('ScheduleUpdateGroupDeletion',
        'mutation ScheduleUpdateGroupDeletion($group: ID!) { update { scheduleUpdateGroupDeletion(group: $group) { id } } }',
        { group });
    const id = update.scheduleUpdateGroupDeletion.id;
    assert(id, `Missing EAS deletion receipt for ${group}`);
    console.log('DELETION_RECEIPT ' + JSON.stringify({ group, id }));
    for (let check = 0; check < 90; check++) {
        const { backgroundJobReceipt } = await graphql('BackgroundJobReceiptById',
            'query BackgroundJobReceiptById($id: ID!) { backgroundJobReceipt { byId(id: $id) { state willRetry } } }',
            { id });
        const receipt = backgroundJobReceipt.byId;
        assert(receipt, `Missing EAS deletion status for ${group}`);
        if (receipt.state === 'SUCCESS') return;
        if (receipt.state === 'FAILURE' && !receipt.willRetry) throw new Error(`EAS deletion failed for ${group}`);
        await pause(1000);
    }
    throw new Error(`EAS deletion status is still pending for ${group}`);
}

const before = await inventory();
const identify = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
console.log('EAS_INVENTORY ' + JSON.stringify({ project, groups: before, digest: identify(before) }));

if (digestToDelete) {
    assert.equal(digestToDelete, identify(before), 'EAS inventory changed. No deletion was submitted.');
    try {
        for (const { group, all, eligible } of before) {
            if (!eligible) {
                console.log('EAS_MIXED_GROUP_RETAINED ' + group);
                continue;
            }
            assert.deepEqual(await members(group), all, `Update group changed before deleting ${group}`);
            await deleteGroup(group);
            console.log('EAS_DELETED ' + JSON.stringify({ group, updates: all.length }));
        }
    } finally {
        const after = await inventory();
        console.log('EAS_REMAINING ' + JSON.stringify({ project, groups: after }));
    }
}
