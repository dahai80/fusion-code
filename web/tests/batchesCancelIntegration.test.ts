import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelBatch, createBatch, getBatch } from '../server/batches';
import { bufferedEvents, cancelRun, isRunning, startRun, subscribe } from '../server/runner';
import { __resetStoreForTest, addRepo, createSession } from '../server/store';

const tempDirs: string[] = [];
const mockKernel = join(import.meta.dir, 'fixtures/mockKernel.ts');

function gitSync(dir: string, args: string[]): void {
    const result = Bun.spawnSync(['git', '-C', dir, ...args]);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
        await Bun.sleep(50);
    }
}

beforeAll(() => {
    const configDir = mkdtempSync(join(tmpdir(), 'fcweb-batch-cancel-config-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'fcweb-batch-cancel-data-'));
    const repoDir = mkdtempSync(join(tmpdir(), 'fcweb-batch-cancel-repo-'));
    tempDirs.push(configDir, dataDir, repoDir);
    process.env.FUSION_CODE_CONFIG_DIR = configDir;
    process.env.FUSION_CODE_WEB_DATA_DIR = dataDir;
    process.env.FUSION_CODE_WEB_KERNEL_BIN = `bun ${mockKernel}`;
    process.env.FUSION_CODE_WEB_ENV_FILE = join(dataDir, 'missing.env');
    process.env.FUSION_AUTH_TOKEN = 'test-token';
    process.env.FUSION_BASE_URL = 'http://127.0.0.1:1';
    __resetStoreForTest();
    gitSync(repoDir, ['init', '-b', 'main']);
    gitSync(repoDir, ['config', 'user.email', 'test@test.local']);
    gitSync(repoDir, ['config', 'user.name', 'Test']);
    writeFileSync(join(repoDir, 'README.md'), '# demo\n');
    gitSync(repoDir, ['add', '.']);
    gitSync(repoDir, ['commit', '-m', 'init']);
});

afterAll(() => {
    for (const key of [
        'FUSION_CODE_CONFIG_DIR',
        'FUSION_CODE_WEB_DATA_DIR',
        'FUSION_CODE_WEB_KERNEL_BIN',
        'FUSION_CODE_WEB_ENV_FILE',
        'FUSION_AUTH_TOKEN',
        'FUSION_BASE_URL',
        'MOCK_DELAY_MS',
    ])
        Reflect.deleteProperty(process.env, key);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('batch cancellation with real runner', () => {
    test('kills the active kernel and persists cancelled state', async () => {
        const repo = addRepo({ name: 'demo', path: tempDirs[2]! });
        process.env.MOCK_DELAY_MS = '8000';
        const result = createBatch({
            repoId: repo.id,
            title: 'cancel integration',
            tasks: [{ title: 'one', message: 'long running task' }],
            createSession: (input) =>
                createSession({
                    ...input,
                    branch: 'main',
                    environment: 'default',
                }),
            startRun,
            subscribe,
            bufferedEvents,
            cancelRun,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const sessionId = result.batch.tasks[0]!.sessionId;
        await waitFor(() => isRunning(sessionId), 5000);
        expect(cancelBatch(result.batch.id).ok).toBe(true);
        await waitFor(() => !isRunning(sessionId), 5000);
        const fresh = getBatch(result.batch.id);
        expect(fresh?.tasks[0]!.state).toBe('cancelled');
        const errors = bufferedEvents(sessionId).filter((event) => event.kind === 'turn_error');
        expect(errors.length).toBe(1);
        expect(errors[0]!.text).toBe('run cancelled by user');
    }, 20000);
});
