import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** OpenClaw 的模板加载器只写入正文，文档站点的 frontmatter 不进入工作区文件。 */
function loadOpenClawTemplate(name: string): string {
    const source = fs.readFileSync(new URL(`../prompts/openclaw/templates/${name}`, import.meta.url), 'utf8');
    return source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\s*/, '');
}

export class MemoryManager {
    private baseDir: string;
    private memoryDir: string;

    constructor(baseDir?: string) {
        this.baseDir = baseDir || path.join(os.homedir(), 'workspace');
        this.memoryDir = path.join(this.baseDir, 'memory');
        this.ensureInit();
    }

    public getBaseDir(): string {
        return this.baseDir;
    }

    private ensureInit(): void {
        if (!fs.existsSync(this.memoryDir)) {
            fs.mkdirSync(this.memoryDir, { recursive: true, mode: 0o700 });
        }
        try {
            fs.chmodSync(this.memoryDir, 0o700);
        } catch {
            // ignore
        }

        const memoryFiles = ['SOUL.md', 'IDENTITY.md', 'USER.md', 'MEMORY.md'];
        for (const name of memoryFiles) {
            const targetFile = path.join(this.baseDir, name);
            if (name !== 'MEMORY.md' && !fs.existsSync(targetFile)) {
                try {
                    fs.writeFileSync(targetFile, loadOpenClawTemplate(name), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                }
            }
            // 保留既有记忆档案的权限策略，用户自己的助理身份文件原样保留。
            if (name === 'IDENTITY.md') continue;
            try {
                fs.chmodSync(targetFile, 0o600);
            } catch {
                // ignore
            }
        }
    }
}
