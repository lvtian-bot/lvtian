import { WebDavProvider } from '../src/services/WebDavProvider';
import { cloudService } from '../src/services/CloudService';

describe('WebDAV 在线保存', () => {
    const createClient = () => new WebDavProvider({
        server: 'https://example.test/dav', username: 'test', password: '',
    });
    const file = 'notes/example.md';

    afterEach(() => {
        cloudService.setProvider(null);
        jest.restoreAllMocks();
    });

    it('每次打开都用同一 GET 响应的正文和版本，另一端先保存时拦住旧版本', async () => {
        let remoteContent = '初始内容';
        let remoteVersion = 1;
        const etag = () => `"v${remoteVersion}"`;
        const writes: (string | null)[] = [];
        jest.spyOn(global, 'fetch').mockImplementation(async (_url, request) => {
            if (request?.method === 'GET') {
                return new Response(remoteContent, { headers: { ETag: etag() } });
            }
            expect(request?.method).toBe('PUT');
            const condition = new Headers(request?.headers).get('If-Match');
            writes.push(condition);
            if (condition !== etag()) return new Response(null, { status: 412 });
            remoteContent = String(request?.body);
            remoteVersion += 1;
            return new Response(null, { status: 204 });
        });

        const app = createClient();
        const other = createClient();
        const initial = await app.getCloudFileContent(file);
        expect(initial).toEqual({ content: '初始内容', etag: '"v1"' });
        await app.uploadContent(file, '第一次保存', initial.etag);
        const reopened = await app.getCloudFileContent(file);
        expect(reopened).toEqual({ content: '第一次保存', etag: '"v2"' });
        await app.uploadContent(file, '第二次保存', reopened.etag);

        const appSnapshot = await app.getCloudFileContent(file);
        const otherSnapshot = await other.getCloudFileContent(file);
        expect(appSnapshot).toEqual({ content: '第二次保存', etag: '"v3"' });
        await other.uploadContent(file, '另一端新版', otherSnapshot.etag);
        await expect(app.uploadContent(file, 'App 草稿', appSnapshot.etag))
            .rejects.toMatchObject({ code: 'PreconditionFailed' });
        expect(writes).toEqual(['"v1"', '"v2"', '"v3"', '"v3"']);
        expect(await app.getCloudFileContent(file)).toEqual({ content: '另一端新版', etag: '"v4"' });
    });

    it('覆盖操作读取当前版本，若在条件写入前再次变化则提示冲突', async () => {
        const fetchMock = jest.spyOn(global, 'fetch')
            .mockResolvedValueOnce(new Response('云端新版', { headers: { ETag: '"v2"' } }))
            .mockResolvedValueOnce(new Response(null, { status: 412 }));
        cloudService.setProvider(createClient());

        await expect(cloudService.overwriteContent(file, '手机草稿'))
            .rejects.toMatchObject({ code: 'PreconditionFailed' });
        expect(fetchMock.mock.calls.map(([, request]) => request?.method)).toEqual(['GET', 'PUT']);
        expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('If-Match')).toBe('"v2"');
    });

    it('副本使用原目录和扩展名，通过条件创建避免覆盖同名文件', async () => {
        jest.spyOn(Date, 'now').mockReturnValue(100);
        const fetchMock = jest.spyOn(global, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(new Response(null, { status: 412 }));
        const app = createClient();
        await app.uploadContentCopy(file, '手机草稿');
        const [url, request] = fetchMock.mock.calls[0];
        expect(url).toBe('https://example.test/dav/notes/example_copy_100.md');
        expect(request?.body).toBe('手机草稿');
        expect(new Headers(request?.headers).get('If-None-Match')).toBe('*');
        await expect(app.uploadContentCopy(file, '另一份草稿')).rejects.toMatchObject({ status: 412 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([undefined, 'W/"v1"', '*', 'unquoted'])('拒绝用版本标识 %s 发出保存请求', async (etag) => {
        const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('文件内容', {
            headers: etag === undefined ? {} : { ETag: etag },
        }));
        const app = createClient();
        const snapshot = await app.getCloudFileContent(file);
        expect(snapshot).toEqual({ content: '文件内容', etag: undefined });
        await expect(app.uploadContent(file, '草稿', etag))
            .rejects.toMatchObject({ code: 'WEBDAV_ETAG_REQUIRED' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
