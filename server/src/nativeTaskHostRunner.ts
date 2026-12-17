// Internal process entry: hold a crash-safe storage lease in the Harness process itself.
// The SQLite file contains no tasks; only the upstream Schedule service schedules work.
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { migrateNativeTaskData, type NativeTaskDataMigrationPaths } from './nativeTaskDataMigration.js';

const [leaseFile, migrationJson, launcher, ...args] = process.argv.slice(2);
if (!leaseFile || !migrationJson || launcher === undefined) throw new Error('native_host_runner_arguments_missing');
const sqlite = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (filename: string) => { exec(sql: string): void; close(): void };
};
const lease = new sqlite.DatabaseSync(leaseFile);
try { lease.exec('BEGIN EXCLUSIVE'); }
catch {
    lease.close();
    process.stderr.write('native_host_storage_locked\n');
    process.exit(73);
}
// An exclusive transaction survives for this process's lifetime. OS cleanup releases
// it even on SIGKILL, including if the supervising server died before the Harness.
let migration: NativeTaskDataMigrationPaths;
try { migration = JSON.parse(migrationJson) as NativeTaskDataMigrationPaths; }
catch { throw new Error('native_host_runner_migration_invalid'); }
const homeLease = migration.nativeRoot && new sqlite.DatabaseSync(path.join(migration.nativeRoot, 'host-lease.sqlite'));
if (homeLease) homeLease.exec('BEGIN EXCLUSIVE');
await migrateNativeTaskData(migration);
process.stderr.write('LVTIAN_NATIVE_TASK_MIGRATION_COMPLETE\n');
// Capture the database in a live listener so runtimes may not finalize the
// lease if a synthetic launcher returns while other handles keep the host alive.
process.stdin.once('end', () => {
    if (homeLease) homeLease.close();
    lease.close();
    process.kill(process.pid, 'SIGTERM');
});
process.stdin.resume();
if (launcher) {
    process.argv = [process.execPath, launcher, ...args];
    const entry = await import(pathToFileURL(launcher).href) as { runCli?: () => Promise<void> };
    if (entry.runCli) await entry.runCli();
} else {
    const [{ runProfile }, { createLaunchEnvironmentSnapshot }] = await Promise.all([
        import('@deepseek-ai/dsh/profile-boot'), import('@deepseek-ai/dsh-launch-environment'),
    ]);
    const appStart = args.indexOf('--host');
    const patchFiles = args.slice(2, appStart).filter((_, index) => index % 2 === 1);
    await runProfile({
        profile: 'web',
        patchFiles,
        args: args.slice(appStart),
        // 模型与插件仅接收绿天宿主环境及绿天 DSH 主目录中的 .env。
        environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env as Record<string, string> }]),
    });
}
