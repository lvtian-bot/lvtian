import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, appendFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { RecordingArchive, chunkSize, digest } from '../dist/recordingArchive.js';
import { RecordingService } from '../dist/recordingService.js';
import { recordingHttp } from '../dist/recordingHttp.js';
import { recordingSummaryPrompt } from '../dist/prompts/recordingSummary.js';
import { FileManager } from '../dist/fileManager.js';

const audio = Buffer.from('recording');
function manifest(...blocks) {
    return { title: '讨论', month: '2026/12', startedAt: 1796137000000, size: Buffer.concat(blocks).length, hashes: blocks.map(digest) };
}

async function fixture(t) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'recording-'));
    const root = path.join(dir, 'recordings');
    const vault = path.join(dir, 'private');
    const service = new RecordingService(root, vault);
    t.after(async () => { service.stop(); await rm(dir, { recursive: true, force: true }); });
    const store = service.archive;
    const { id } = await store.begin(manifest(audio));
    await store.chunk(id, 0, audio.toString('base64'));
    return { dir, root, vault, service, store, id };
}

test('断网、重启与重复发包后续传，拒绝乱序和内容不符的分块，完整文件才可见', async t => {
    const { root, store } = await fixture(t);
    const first = randomBytes(chunkSize);
    const meta = manifest(first, audio);
    const { id } = await store.begin(meta);
    assert.equal((await store.list()).length, 1);
    await assert.rejects(store.chunk(id, chunkSize, audio.toString('base64')), { status: 409 });
    await assert.rejects(store.chunk(id, 0, Buffer.alloc(chunkSize).toString('base64')), { status: 409 });
    const send = () => store.chunk(id, 0, first.toString('base64'));
    await Promise.all([send(), send()]);
    await appendFile(store.file(id, 'audio.part'), 'x');
    const resumed = new RecordingArchive(root);
    assert.deepEqual(await resumed.begin(meta), { id, offset: chunkSize });
    await resumed.chunk(id, chunkSize, audio.toString('base64'));
    assert.equal((await resumed.begin(meta)).offset, meta.size);
    assert.equal((await store.list()).length, 2);
    assert.deepEqual(await readFile(store.file(id, 'audio.m4a')), Buffer.concat([first, audio]));
    await resumed.verify(id);
    await writeFile(store.file(id, 'audio.m4a'), Buffer.alloc(meta.size));
    await assert.rejects(resumed.verify(id), { status: 409 });
    await assert.rejects(store.begin({ ...meta, title: '../bad' }), { status: 400 });
    await assert.rejects(store.remove('../bad'), { status: 400 });
});

test('配置接口不回传密钥，通用文件接口不能访问凭据，下载和清除可用', async t => {
    const { service, id, dir, vault } = await fixture(t);
    const server = createServer((req, res) => recordingHttp(req, res, new URL(req.url, 'http://localhost'), service, async () => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        return JSON.parse(raw);
    }, false));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const call = (route, body) => fetch('http://127.0.0.1:' + server.address().port + '/api/recordings/' + route,
        body ? { method: 'POST', body: JSON.stringify(body) } : {});
    const input = randomBytes(32).toString('hex');
    const response = await (await call('settings', { field: 'apiKey', input })).json();
    assert.equal(response.configured, true);
    assert.equal(JSON.stringify(response).includes(input), false);
    assert.equal((await readFile(path.join(vault, 'settings'))).includes(input), false);
    assert.equal((await service.settings.read()).apiKey === input, true);
    const manager = new FileManager(dir, dir);
    manager.protectDirectory(vault);
    await assert.rejects(manager.resolveAndValidatePath(path.join(vault, 'master')));
    assert.deepEqual(Buffer.from(await (await call('audio?id=' + id)).arrayBuffer()), audio);
    assert.equal((await (await call('settings', { field: 'apiKey', input: '' })).json()).configured, false);
    await call('remove', { id });
    assert.equal((await call('status?id=' + id)).status, 404);
});

async function worker(t) {
    const f = await fixture(t);
    await f.service.settings.update('apiKey', randomBytes(16).toString('hex'));
    const state = { submitted: 0, summarized: 0, mode: 'ok' };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.includes('uploads?')) return Response.json({ data: {
            upload_host: state.mode === 'bad' ? 'https://aliyuncs.com.invalid' : 'https://media.aliyuncs.com',
            upload_dir: 'uploads', x_oss_object_acl: 'private',
        } });
        if (url.startsWith('https://media.aliyuncs.com')) {
            assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()), audio);
            return new Response('');
        }
        if (url.endsWith('/asr/transcription')) {
            state.submitted++;
            if (state.mode === 'lost') throw new Error('offline');
            return Response.json({ output: { task_id: 'job-1' } });
        }
        if (url.endsWith('/tasks/job-1')) {
            if (state.mode === 'pending') return Response.json({ output: { task_status: 'RUNNING' } });
            return Response.json({ output: { task_status: 'SUCCEEDED', results: [
                { subtask_status: 'SUCCEEDED', transcription_url: 'https://result.aliyuncs.com/file' },
            ] } });
        }
        if (url === 'https://result.aliyuncs.com/file') return Response.json({ transcripts: [{ sentences: [
            { begin_time: 1555, end_time: 5700, text: '周五前给出方案', speaker_id: 0 },
        ] }] });
        if (url.endsWith('chat/completions')) {
            state.summarized++;
            assert.deepEqual(JSON.parse(options.body).messages, [
                { role: 'system', content: recordingSummaryPrompt }, { role: 'user', content: '说话人1　周五前给出方案' },
            ]);
            if (state.mode === 'failed') return new Response('', { status: 400 });
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '# 项目周会' } }] });
        }
        throw new Error('unexpected request');
    });
    const wait = async (phase, service = f.service) => {
        for (let i = 0; i < 100; i++) {
            const result = await service.status(f.id);
            if (result.phase === phase && (phase !== 'transcribing' || result.checkedAt)) return result;
            await delay(15);
        }
        assert.fail('expected ' + phase + ', got ' + (await service.status(f.id)).phase);
    };
    return { ...f, state, wait };
}

test('只有手动启动才付费，服务端自动完成，重复提交和总结重试不会重复转写', async t => {
    const { service, state, wait, id } = await worker(t);
    await service.recover();
    assert.equal((await service.status(id)).phase, 'ready');
    assert.equal(state.submitted, 0);
    state.mode = 'failed';
    await Promise.all([service.start(id, { revision: 0 }), service.start(id, { revision: 0 })]);
    assert.match((await wait('processFailed')).transcript, /00:00:01.555.*说话人 1/);
    state.mode = 'ok';
    await service.start(id, { revision: 1 });
    assert.equal((await wait('ready')).summary, '# 项目周会\n');
    assert.equal(state.submitted, 1);
    assert.equal(state.summarized, 2);
    assert.equal((await service.archive.list())[0].summaryTitle, '项目周会');
});

test('服务器重启后接着查询，手机不参与轮询千问', async t => {
    const { service, state, wait, id, root, vault } = await worker(t);
    state.mode = 'pending';
    await service.start(id, { revision: 0 });
    await wait('transcribing');
    service.stop();
    state.mode = 'ok';
    const recovered = new RecordingService(root, vault);
    t.after(() => recovered.stop());
    await recovered.recover();
    assert.ok((await wait('ready', recovered)).summary);
    assert.equal(state.submitted, 1);
});

test('回执丢失不自动重发，明确重转才继续，非千问上传地址被拒绝', async t => {
    const { service, state, wait, id } = await worker(t);
    state.mode = 'bad';
    await service.start(id, { revision: 0 });
    await wait('processFailed');
    assert.equal(state.submitted, 0);
    state.mode = 'lost';
    await service.start(id, { revision: 1 });
    await wait('uncertain');
    await service.start(id, { revision: 2 });
    assert.equal((await service.status(id)).phase, 'uncertain');
    state.mode = 'ok';
    await service.start(id, { revision: 2, restart: true });
    await wait('ready');
    assert.equal(state.submitted, 2);
});
