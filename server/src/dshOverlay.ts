import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import yaml from 'yaml';

/** 安装路径或配置变化时生成新补丁。同名文件只复用，不覆盖手动修改。 */
export async function writeDshOverlay(
    root: string, prefix: string, patches: readonly object[], conflict?: string,
): Promise<string> {
    const content = yaml.stringify(patches);
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
    const target = path.join(root, `${prefix}-${digest}.patch.yml`);
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
        await writeFile(target, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await readFile(target, 'utf8') !== content) throw conflict ? new Error(conflict) : error;
    }
    return target;
}
