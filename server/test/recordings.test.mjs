import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, appendFile, rm, writeFile, readdir, mkdir, symlink, rename, link, lstat } from 'node:fs/promises';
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
    const root = path.join(dir, 'workspace', '.lvtian', 'recordings');
    const outputs = path.join(dir, 'Recordings');
    const vault = path.join(dir, 'private');
    const service = new RecordingService(root, vault, outputs);
    t.after(async () => { service.stop(); await rm(dir, { recursive: true, force: true }); });
    const store = service.archive;
    const { id } = await store.begin(manifest(audio));
    await store.chunk(id, 0, audio.toString('base64'));
    return { dir, root, vault, service, store, id, outputs, month: path.join(outputs, '2026', '12') };
}

test('断网、重启与重复发包后续传，拒绝乱序和内容不符的分块，完整文件才可见', async t => {
    const { root, store, outputs } = await fixture(t);
    const first = randomBytes(chunkSize);
    const meta = { ...manifest(first, audio), title: '早会' };
    const { id } = await store.begin(meta);
    assert.equal((await store.list()).length, 1);
    await assert.rejects(store.chunk(id, chunkSize, audio.toString('base64')), { status: 409 });
    await assert.rejects(store.chunk(id, 0, Buffer.alloc(chunkSize).toString('base64')), { status: 409 });
    const send = () => store.chunk(id, 0, first.toString('base64'));
    await Promise.all([send(), send()]);
    await appendFile(store.file(id, 'audio.part'), 'x');
    const resumed = new RecordingArchive(root, outputs);
    assert.deepEqual(await resumed.begin(meta), { id, offset: chunkSize });
    await resumed.chunk(id, chunkSize, audio.toString('base64'));
    assert.equal((await resumed.begin(meta)).offset, meta.size);
    assert.equal((await store.list()).length, 2);
    assert.deepEqual(await readFile((await store.get(id)).audioPath), Buffer.concat([first, audio]));
    await resumed.verify(id);
    await writeFile((await store.get(id)).audioPath, Buffer.alloc(meta.size));
    await assert.rejects(resumed.verify(id), { status: 404 });
    await assert.rejects(store.begin({ ...meta, title: '../bad' }), { status: 400 });
    await assert.rejects(store.remove('../bad'), { status: 400 });
});

test('按版本只读获取未转录的 M4A、AAC 和 MP3 时长，损坏或已换版本不返回旧值', async t => {
    const { store, id, month } = await fixture(t);
    const { Output, Mp4OutputFormat, BufferTarget, EncodedAudioPacketSource, EncodedPacket } = await import('mediabunny');
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    const source = new EncodedAudioPacketSource('aac');
    output.addAudioTrack(source);
    await output.start();
    const frame = Buffer.from('211004608c1c', 'hex'), duration = 1024 / 44100;
    const decoderConfig = { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, description: Uint8Array.of(0x12, 0x10) };
    for (let i = 0; i < 100; i++) await source.add(new EncodedPacket(frame, 'key', i * duration, duration), { decoderConfig });
    await output.finalize();
    const adts = Buffer.concat([Buffer.from('fff1508001bffc', 'hex'), frame]);
    const mp3 = Buffer.concat([Buffer.from('fffb9064', 'hex'), Buffer.alloc(413)]);
    await writeFile(path.join(month, 'a.m4a'), Buffer.from(output.target.buffer));
    await writeFile(path.join(month, 'b.aac'), Buffer.concat(Array(100).fill(adts)));
    await writeFile(path.join(month, 'c.mp3'), Buffer.concat(Array(100).fill(mp3)));
    const rows = (await store.list()).filter(row => row.external).sort((a, b) => a.title.localeCompare(b.title));
    assert.deepEqual(await Promise.all(rows.map(row => store.duration(row.id))), [2322, 2322, 2612]);
    await assert.rejects(store.duration(id));
    await appendFile(path.join(month, 'b.aac'), adts);
    await assert.rejects(store.duration(rows[1].id), { status: 404 });
    assert.equal(await store.duration((await store.list()).find(row => row.title === 'b').id), 2345);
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
            assert.equal(JSON.parse(options.body).parameters.diarization_enabled, true);
            state.submitted++;
            if (state.mode === 'lost') throw new Error('offline');
            return Response.json({ output: { task_id: 'job-1' } });
        }
        if (url.endsWith('/tasks/job-1')) {
            if (state.mode === 'offline') throw new TypeError('fetch failed');
            if (state.mode === 'pending') return Response.json({ output: { task_status: 'RUNNING' } });
            return Response.json({ output: { task_status: 'SUCCEEDED', results: [
                { subtask_status: 'SUCCEEDED', transcription_url: 'https://result.aliyuncs.com/file' },
            ] } });
        }
        if (url === 'https://result.aliyuncs.com/file') await state.beforeTranscriptResult?.();
        if (url === 'https://result.aliyuncs.com/file') return Response.json({ transcripts: [{ sentences: [
            { begin_time: 1555, end_time: 5700, text: '周五前给出方案', speaker_id: 0 },
        ] }] });
        if (url.endsWith('chat/completions')) {
            state.summarized++;
            await state.beforeSummaryResult?.();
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
    await Promise.all([service.start(id, { revision: 0, duration: 7_200_001 }), service.start(id, { revision: 0, duration: 7_200_001 })]);
    assert.match((await wait('processFailed')).transcript, /00:00:01.555.*说话人 1/);
    state.mode = 'ok';
    await service.start(id, { revision: 1 });
    assert.equal((await wait('ready')).summary, '# 项目周会\n');
    assert.equal(state.submitted, 1);
    assert.equal(state.summarized, 2);
    assert.equal((await service.archive.list())[0].summaryTitle, '项目周会');
});

test('服务器重启后接着查询，手机不参与轮询千问', async t => {
    const { service, state, wait, id, root, vault, outputs } = await worker(t);
    state.mode = 'pending';
    await service.start(id, { revision: 0 });
    await wait('transcribing');
    service.stop();
    state.mode = 'ok';
    const recovered = new RecordingService(root, vault, outputs);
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

test('成品沿用原文件名和录制年月，只有音频、原文及以首个顶层一级标题命名的总结进入同步目录', async t => {
    const { outputs, store, service, id, month, wait } = await worker(t);
    assert.deepEqual(await readdir(outputs), ['2026']);
    assert.deepEqual(await readdir(path.join(outputs, '2026')), ['12']);
    assert.deepEqual(await readdir(month), ['讨论.m4a']);
    await service.start(id, { revision: 0 });
    const result = await wait('ready');
    assert.deepEqual((await readdir(month)).sort(), ['讨论.m4a', '讨论.md', '讨论-项目周会.md'].sort());
    assert.deepEqual(await readFile(path.join(month, '讨论.m4a')), audio);
    assert.equal(await readFile(path.join(month, '讨论.md'), 'utf8'), result.transcript);
    assert.equal(await readFile(path.join(month, '讨论-项目周会.md'), 'utf8'), result.summary);
    const state = await readdir(store.file(id, ''));
    assert.ok(state.includes('segments.json') && state.includes('job.json'));
    assert.ok(state.every(name => name.endsWith('.json')));
    await service.remove(id);
    assert.deepEqual(await readdir(month), []);
});

test('同月同名不覆盖、不加序号，跨月同名分别保存，断点文件只存在工作区', async t => {
    const { store, month, outputs, id } = await fixture(t);
    const other = Buffer.from('different');
    await assert.rejects(store.begin(manifest(other)), { status: 412 });
    const next = await store.begin({ ...manifest(other), month: '2027/01' });
    await store.chunk(next.id, 0, other.toString('base64'));
    assert.deepEqual(await readFile(path.join(outputs, '2027', '01', '讨论.m4a')), other);
    const block = Buffer.alloc(chunkSize);
    const meta = { ...manifest(block, audio), title: '2026-12-19_14-30-00' };
    const partial = await store.begin(meta);
    await store.chunk(partial.id, 0, block.toString('base64'));
    assert.deepEqual(await readdir(month), ['讨论.m4a']);
    assert.deepEqual(await readFile(store.file(partial.id, 'audio.part')), block);
    await store.chunk(partial.id, chunkSize, audio.toString('base64'));
    const { files } = await store.get(partial.id);
    await files.saveNote('transcript', '原文');
    await files.saveNote('summary', '> # 引用标题\n\n# **项目** / 周会：进度 | 事项 #\n\n# 第二个主题');
    assert.deepEqual((await readdir(month)).sort(), [
        '讨论.m4a', '2026-12-19_14-30-00.m4a', '2026-12-19_14-30-00.md', '2026-12-19_14-30-00-项目 周会：进度 事项.md',
    ].sort());
    await store.remove(partial.id);
    assert.deepEqual(await readFile((await store.get(id)).audioPath), audio);
});

test('无标题用总结，长标题按 UTF-8 字节截断，标题与更长录音名冲突时不写入', async t => {
    const { store, month, id } = await fixture(t);
    const { files } = await store.get(id);
    await writeFile(path.join(month, '讨论-一组.m4a'), 'other');
    for (const name of ['一组', '一组-周会']) {
        await assert.rejects(files.saveNote('summary', '# ' + name), { status: 409 });
    }
    await files.saveNote('summary', '## 二级标题');
    assert.equal(await readFile(path.join(month, '讨论-总结.md'), 'utf8'), '## 二级标题');
    const long = await store.begin({ ...manifest(audio), title: '新-讨论' });
    await store.chunk(long.id, 0, audio.toString('base64'));
    const text = '# ' + '天'.repeat(100);
    await (await store.get(long.id)).files.saveNote('summary', text);
    const name = (await readdir(month)).find(file => file.startsWith('新-讨论-'));
    assert.equal(name, '新-讨论-' + '天'.repeat(Math.floor((255 - Buffer.byteLength('新-讨论-.md')) / 3)) + '.md');
    assert.equal(await readFile(path.join(month, name), 'utf8'), text);
});

test('同步工具放入的同名文件不被覆盖，替换过的音频和文稿不随原登记删除', async t => {
    const { month, store, id } = await fixture(t);
    const { files, audioPath } = await store.get(id);
    await writeFile(path.join(month, '讨论.md'), '外部文稿');
    await assert.rejects(files.saveNote('transcript', '内置文稿'), { status: 412 });
    await files.saveNote('summary', '# 例会');
    const replacement = path.join(month, 'temporary');
    await writeFile(replacement, '另一份总结');
    await rename(replacement, path.join(month, '讨论-例会.md'));
    await writeFile(replacement, Buffer.alloc(audio.length));
    await rename(replacement, audioPath);
    await assert.rejects(store.verify(id), { status: 404 });
    await store.remove(id);
    assert.equal(await readFile(path.join(month, '讨论.md'), 'utf8'), '外部文稿');
    assert.equal(await readFile(path.join(month, '讨论-例会.md'), 'utf8'), '另一份总结');
    assert.deepEqual(await readFile(audioPath), Buffer.alloc(audio.length));
});

test('不沿年月目录的符号链接向外写入或删除', async t => {
    const { store, outputs, dir } = await fixture(t);
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(outputs, '2027'), 'dir');
    await assert.rejects(store.begin({ ...manifest(audio), month: '2027/01' }), { status: 409 });
    assert.deepEqual(await readdir(elsewhere), []);
});

test('同名总结阻止写入，移走冲突文件后重试不会重复付费', async t => {
    const { service, state, wait, id, month } = await worker(t);
    const target = path.join(month, '讨论-项目周会.md');
    state.beforeSummaryResult = () => writeFile(target, '外部总结');
    await service.start(id, { revision: 0 });
    await wait('processFailed');
    assert.equal(await readFile(target, 'utf8'), '外部总结');
    await rename(target, path.join(month, '另外保存.md'));
    await service.start(id, { revision: 1 });
    assert.equal((await wait('ready')).summary, '# 项目周会\n');
    assert.equal(state.submitted, 1);
    assert.equal(state.summarized, 1);
});

test('工作区与用户目录不同盘时，成品位置和命名仍相同', { skip: process.platform !== 'linux' }, async t => {
    const { outputs, month } = await fixture(t);
    const root = await mkdtemp(path.join('/dev/shm', 'recording-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new RecordingArchive(root, outputs);
    const { id } = await store.begin({ ...manifest(audio), title: '跨盘' });
    await store.chunk(id, 0, audio.toString('base64'));
    const { files } = await store.get(id);
    await files.saveNote('transcript', '原文');
    assert.deepEqual(await readFile(path.join(month, '跨盘.m4a')), audio);
    assert.equal(await files.note('transcript'), '原文');
    assert.deepEqual((await readdir(month)).sort(), ['讨论.m4a', '跨盘.m4a', '跨盘.md'].sort());
});

test('原文发布冲突立即进入可重试状态，重试沿用已保存的分段', async t => {
    const { service, state, wait, id, month } = await worker(t);
    const file = path.join(month, '讨论.md');
    state.beforeTranscriptResult = () => writeFile(file, '已有原文');
    await service.start(id, { revision: 0 });
    const failure = await wait('processFailed');
    assert.equal(state.submitted, 1);
    assert.equal(state.summarized, 0);
    assert.equal(await readFile(file, 'utf8'), '已有原文');
    await rename(file, path.join(month, '移走的原文.md'));
    await service.start(id, { revision: failure.revision });
    const result = await wait('ready');
    assert.match(result.transcript, /周五前给出方案/);
    assert.equal(state.submitted, 1);
    assert.equal(state.summarized, 1);
});

test('查询千问时断网仍可自动恢复，不重发转写请求', async t => {
    const { service, state, wait, id } = await worker(t);
    state.mode = 'offline';
    const schedule = globalThis.setTimeout;
    let retries = 0;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (ms === 15_000) {
            retries++;
            state.mode = 'ok';
            return schedule(callback, 1, ...args);
        }
        return schedule(callback, ms, ...args);
    });
    await service.start(id, { revision: 0 });
    assert.ok((await wait('ready')).summary);
    assert.equal(retries, 1);
    assert.equal(state.submitted, 1);
});

test('跨盘成品发布后清理前退出，重启可恢复登记并清理临时链接', { skip: process.platform !== 'linux' }, async t => {
    const { outputs, month, dir } = await fixture(t);
    const root = await mkdtemp(path.join('/dev/shm', 'recording-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new RecordingArchive(root, outputs);
    const meta = { ...manifest(audio), title: '跨盘恢复' };
    const { id } = await store.begin(meta);
    await store.chunk(id, 0, audio.toString('base64'));
    const { files } = await store.get(id);
    await files.saveNote('transcript', '原文');
    const simulateExit = async kind => {
        const receipt = store.file(id, kind + '.json');
        const stamp = JSON.parse(await readFile(receipt, 'utf8'));
        const temp = path.join(dir, stamp.staging.directory);
        await mkdir(temp);
        await link(path.join(month, stamp.name), path.join(temp, 'data'));
        const source = store.file(id, kind + '.part');
        await writeFile(source, await readFile(path.join(temp, 'data')));
        const info = await lstat(source, { bigint: true });
        stamp.staging.sourceVersion = [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs].join(':');
        await writeFile(receipt, JSON.stringify(stamp));
        return [temp, source];
    };
    const leftovers = [...await simulateExit('audio'), ...await simulateExit('transcript')];
    const recovered = new RecordingArchive(root, outputs);
    const visible = await recovered.list();
    assert.equal(visible.length, 2);
    assert.equal(visible.filter(item => item.id === id).length, 1);
    assert.equal((await recovered.begin(meta)).offset, audio.length);
    assert.equal(await (await recovered.get(id)).files.note('transcript'), '原文');
    for (const file of leftovers) await assert.rejects(lstat(file), { code: 'ENOENT' });
    await recovered.verify(id);
});

test('只扫描实际年月目录下非空 M4A/AAC/MP3，保留原始扩展名且忽略其他格式', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'recording-discovery-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'state');
    const outputs = path.join(dir, 'Recordings');
    const month = path.join(outputs, '2026', '12');
    const name = '2026-12-19_14-30-00';
    const store = new RecordingArchive(root, outputs);
    assert.deepEqual(await store.list(), []);
    await mkdir(path.join(month, 'sub'), { recursive: true });
    await mkdir(path.join(outputs, '2026', '13'));
    await writeFile(path.join(month, name + '.m4a'), audio);
    await writeFile(path.join(month, 'voice.aac'), audio);
    await writeFile(path.join(month, 'podcast.MP3'), audio);
    for (const candidate of ['top.m4a', '2026/13/a.m4a', '2026/12/old.wav', '2026/12/notes.txt', '2026/12/sub/b.m4a']) {
        await writeFile(path.join(outputs, candidate), audio);
    }
    await writeFile(path.join(month, 'empty.m4a'), '');
    await writeFile(path.join(month, 'empty.mp3'), '');
    await symlink(path.join(outputs, 'top.m4a'), path.join(month, 'link.m4a'));
    const rows = await store.list();
    assert.equal(rows.length, 3);
    const m4a = rows.find(item => item.title === name);
    const aac = rows.find(item => item.title === 'voice');
    const mp3 = rows.find(item => item.title === 'podcast');
    const startedAt = new Date(2026, 11, 19, 14, 30).getTime();
    assert.deepEqual(m4a, { id: m4a.id, title: name, month: '2026/12', startedAt, size: audio.length, external: true });
    assert.equal(aac.extension, '.aac');
    assert.equal(mp3.extension, '.MP3');
    const expected = digest(JSON.stringify({ title: name, month: m4a.month, startedAt, size: audio.length, hashes: [digest(audio)] }));
    assert.deepEqual(await store.verify(m4a.id), { id: m4a.id, contentId: expected });
    const expectedAac = digest(JSON.stringify({ title: 'voice', month: '2026/12', startedAt: aac.startedAt, size: audio.length, hashes: [digest(audio)], extension: '.aac' }));
    assert.deepEqual(await store.verify(aac.id), { id: aac.id, contentId: expectedAac });
    assert.deepEqual(await store.list(), rows);
    const restarted = new RecordingArchive(root, outputs);
    assert.equal((await restarted.get(m4a.id)).audioPath, path.join(month, name + '.m4a'));
    assert.equal((await restarted.get(aac.id)).audioPath, path.join(month, 'voice.aac'));
    assert.equal((await restarted.get(mp3.id)).audioPath, path.join(month, 'podcast.MP3'));
    await assert.rejects(lstat(root), { code: 'ENOENT' });
});

test('原文按全名，总结按最长前缀，标题随正文变化，多份候选不猜测，外部文稿不联动删除', async t => {
    const { month, store, service, id } = await fixture(t);
    const put = (name, text) => writeFile(path.join(month, name), text);
    await put('讨论-一组.m4a', audio);
    await put('讨论-一组.md', '外部原文');
    await put('讨论-一组-进度.md', '# 项目进度');
    await put('讨论-进度.md', '# 部门进度');
    const rows = await store.list();
    assert.equal(rows.find(r => r.id === id).summaryTitle, '部门进度');
    const group = rows.find(r => r.title === '讨论-一组');
    assert.equal(group.summaryTitle, '项目进度');
    assert.equal((await service.status(group.id)).transcript, '外部原文');
    assert.equal((await service.status(id)).transcript, undefined);
    await put('讨论-一组-进度.md', '# 修订后的项目进度');
    assert.equal((await store.list()).find(r => r.id === group.id).summaryTitle, '修订后的项目进度');
    await put('讨论-一组-另一份.md', '# 另一份');
    assert.equal((await service.status(group.id)).summary, undefined);
    assert.equal((await store.list()).find(r => r.id === group.id).summaryTitle, undefined);
    await service.remove(group.id);
    await assert.rejects(lstat(path.join(month, '讨论-一组.m4a')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(month, '讨论-一组.md'), 'utf8'), '外部原文');
    assert.equal(await readFile(path.join(month, '讨论-一组-进度.md'), 'utf8'), '# 修订后的项目进度');
    assert.deepEqual(await readFile(path.join(month, '讨论.m4a')), audio);
});

test('同名替换后旧版本不能读取、删除或校验，移动到另一个月后按实际目录分组', async t => {
    const { outputs, month, store } = await fixture(t);
    const file = path.join(month, '补录.m4a');
    await writeFile(file, audio);
    const old = (await store.list()).find(r => r.external);
    await writeFile(path.join(month, 'temp'), Buffer.alloc(audio.length));
    await rename(path.join(month, 'temp'), file);
    await assert.rejects(store.get(old.id), { status: 404 });
    await assert.rejects(store.remove(old.id), { status: 409 });
    const row = (await store.list()).find(r => r.external);
    assert.notEqual(row.id, old.id);
    await store.remove(old.id);
    assert.deepEqual(await readFile(file), Buffer.alloc(audio.length));
    const next = path.join(outputs, '2025', '01');
    await mkdir(next, { recursive: true });
    await rename(file, path.join(next, '补录.m4a'));
    const moved = (await store.list()).find(r => r.external);
    assert.equal(moved.month, '2025/01');
    assert.equal(moved.startedAt, new Date(2025, 0, 1).getTime());
    await assert.rejects(store.verify(row.id), { status: 404 });
});

test('外部普通 Markdown 只读，已分段的原文手动生成总结时不再上传或转写', async t => {
    const { service, store, state, month } = await worker(t);
    await writeFile(path.join(month, '例会.m4a'), audio);
    const original = path.join(month, '例会.md');
    await writeFile(original, '自行整理的原文');
    const { id } = (await store.list()).find(r => r.external);
    assert.equal((await service.start(id, { revision: 0 })).phase, 'ready');
    assert.equal(state.submitted + state.summarized, 0);
    const text = '# 原文\n\n**[00:00:01.555–00:00:05.700] 说话人 1**　周五前给出方案\n';
    await writeFile(original, text);
    await service.start(id, { revision: 0 });
    for (let i = 0; i < 100 && (await service.status(id)).phase !== 'ready'; i++) await delay(15);
    assert.equal((await service.status(id)).summary, '# 项目周会\n');
    assert.equal(state.submitted, 0);
    assert.equal(state.summarized, 1);
    assert.equal(await readFile(original, 'utf8'), text);
});

test('AAC 与 MP3 支持上传、下载 MIME 类型、千问真实格式及默认 M4A 兼容', async t => {
    const { service, store, month } = await fixture(t);
    const aacMeta = { ...manifest(audio), title: '语音', extension: '.aac' };
    const mp3Meta = { ...manifest(audio), title: '语音', extension: '.mp3' };
    const aac = await store.begin(aacMeta);
    await store.chunk(aac.id, 0, audio.toString('base64'));
    const mp3 = await store.begin(mp3Meta);
    await store.chunk(mp3.id, 0, audio.toString('base64'));
    assert.equal(await readFile(store.file(aac.id, 'manifest.json'), 'utf8'), JSON.stringify(aacMeta));
    assert.equal(await readFile(store.file(mp3.id, 'manifest.json'), 'utf8'), JSON.stringify(mp3Meta));

    const m4aRaw = await readFile(store.file((await store.list()).find(r => r.title === '讨论').id, 'manifest.json'), 'utf8');
    assert.equal(m4aRaw.includes('extension'), false);
    await assert.rejects(store.begin({ ...manifest(audio), title: '坏格式', extension: '.wav' }), { status: 400 });

    const server = createServer((req, res) => recordingHttp(req, res, new URL(req.url, 'http://localhost'), service, async () => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        return JSON.parse(raw);
    }, false));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = 'http://127.0.0.1:' + server.address().port + '/api/recordings/audio?id=';
    assert.equal((await fetch(base + aac.id)).headers.get('content-type'), 'audio/aac');
    assert.equal((await fetch(base + mp3.id)).headers.get('content-type'), 'audio/mpeg');

    await writeFile(path.join(month, '语音.md'), '共享原文');
    await writeFile(path.join(month, '语音-纪要.md'), '# 纪要');
    assert.equal((await service.status(aac.id)).transcript, undefined);
    assert.equal((await service.status(mp3.id)).summary, undefined);
    await assert.rejects((await store.get(aac.id)).files.saveNote('transcript', '新原文'), { status: 409 });

    await writeFile(path.join(month, '单独.aac'), audio);
    const { files } = await store.get((await store.list()).find(r => r.title === '单独').id);
    await writeFile(path.join(month, '单独-一组.mp3'), audio);
    await assert.rejects(files.saveNote('summary', '# 一组'), { status: 409 });

    await service.settings.update('apiKey', randomBytes(16).toString('hex'));
    const uploaded = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.includes('uploads?')) return Response.json({ data: {
            upload_host: 'https://media.aliyuncs.com', upload_dir: 'uploads', x_oss_object_acl: 'private',
        } });
        if (url.startsWith('https://media.aliyuncs.com')) {
            const file = options.body.get('file');
            uploaded.push({ key: options.body.get('key'), name: file.name, type: file.type });
            return new Response('');
        }
        if (url.endsWith('/asr/transcription')) return Response.json({ output: { task_id: 'job-mp3' } });
        if (url.endsWith('/tasks/job-mp3')) return Response.json({ output: { task_status: 'SUCCEEDED', results: [
            { subtask_status: 'SUCCEEDED', transcription_url: 'https://result.aliyuncs.com/file' },
        ] } });
        if (url === 'https://result.aliyuncs.com/file') return Response.json({ transcripts: [{ sentences: [
            { begin_time: 0, end_time: 1000, text: '测试' },
        ] }] });
        if (url.endsWith('chat/completions')) return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '# 语音总结' } }] });
        throw new Error('unexpected request');
    });
    const solo = await store.begin({ ...manifest(audio), title: '独奏', extension: '.MP3' });
    await store.chunk(solo.id, 0, audio.toString('base64'));
    await service.start(solo.id, { revision: 0 });
    for (let i = 0; i < 100 && (await service.status(solo.id)).phase !== 'ready'; i++) await delay(15);
    assert.equal(uploaded.length, 1);
    assert.match(uploaded[0].key, /\.mp3$/);
    assert.equal(uploaded[0].name, 'recording.mp3');
    assert.equal(uploaded[0].type, 'audio/mpeg');
    assert.equal((await service.status(solo.id)).summary, '# 语音总结\n');
});
