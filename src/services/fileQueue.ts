import { normalizePath } from '../utils/pathUtils';

// 同一文件分别串行化本地读改写、远端传输。保存不等待网络。
export function createFileQueue() {
    const tails = new Map<string, Promise<void>>();
    return async function run<T>(file: string, operation: () => Promise<T>): Promise<T> {
        const key = normalizePath(file);
        const result = (tails.get(key) ?? Promise.resolve()).then(operation);
        const tail = result.then(() => undefined, () => undefined);
        tails.set(key, tail);
        try {
            return await result;
        } finally {
            if (tails.get(key) === tail) tails.delete(key);
        }
    };
}

export const withLocalFile = createFileQueue();
