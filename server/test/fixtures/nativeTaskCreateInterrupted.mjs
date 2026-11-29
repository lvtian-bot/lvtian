import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { NativeTaskService } from '../../dist/nativeTaskService.js';

const [workspace, metadataPath, catalogPath, payload] = process.argv.slice(2);
const { input, task, nativeTiming } = JSON.parse(payload);
const service = new NativeTaskService({
  workspace,
  metadataPath,
  clientFactory: async () => ({
    createSession: async () => ({ sessionId: task.target.sessionId }),
    create: async ({ target, timing }) => {
      assert.deepEqual(timing, nativeTiming);
      await fs.writeFile(catalogPath, JSON.stringify([{ ...task, target }]), { flag: 'wx', flush: true });
      // Terminate after the authoritative write, before returning to the Lvtian service.
      process.exit(79);
    },
  }),
});
await service.create(input);
