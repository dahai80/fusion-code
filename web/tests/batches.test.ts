import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelBatch, createBatch, getBatch, listBatches } from '../server/batches';

// P2-2 (epic #531): batch-parallel workbench backend — session fan-out,
// concurrency-capped scheduler driven by stubbed run/subscribe collaborators.

const tempDirs: string[] = [];

beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-web-batches-'));
    process.env.FUSION_CODE_CONFIG_DIR = dir;
    process.env.FUSION_CODE_WEB_DATA_DIR = join(dir, 'web');
    tempDirs.push(dir);
});

afterEach(() => {
    Reflect.deleteProperty(process.env, 'FUSION_CODE_CONFIG_DIR');
    Reflect.deleteProperty(process.env, 'FUSION_CODE_WEB_DATA_DIR');
});

function harness(
    overrides: {
        startRun?: (input: { sessionId: string; message: string }) => Promise<{ ok: boolean; error?: string }>;
        subscribe?: (sessionId: string, fn: (event: { kind: string; text?: string }) => void) => () => void;
    } = {}
) {
    const created: string[] = [];
    const started: Array<{ sessionId: string; message: string }> = [];
    const listeners = new Map<string, (event: { kind: string; text?: string }) => void>();
    let seq = 0;
    return {
        created,
        started,
        listeners,
        createSession: (_input: { title: string }) => {
            const id = `sess-${++seq}`;
            created.push(id);
            return { id };
        },
        startRun: async (input: { sessionId: string; message: string }) => {
            started.push(input);
            return overrides.startRun ? overrides.startRun(input) : { ok: true };
        },
        subscribe: (sessionId: string, fn: (event: { kind: string; text?: string }) => void) => {
            listeners.set(sessionId, fn);
            return overrides.subscribe ? overrides.subscribe(sessionId, fn) : () => listeners.delete(sessionId);
        },
    };
}

async function settle(ms = 100): Promise<void> {
    await Bun.sleep(ms);
}

describe('createBatch', () => {
    test('validates repo and task list', () => {
        const h = harness();
        const noRepo = createBatch({ repoId: '', title: 'x', tasks: [{ title: 'a', message: 'm' }], ...h } as never);
        expect(noRepo.ok).toBe(false);
        const noRepo2 = createBatch({
            repoId: 'missing',
            title: 'x',
            tasks: [{ title: 'a', message: 'm' }],
            ...h,
        } as never);
        expect(noRepo2.ok).toBe(false);
    });

    test('creates one isolated session per task and persists the batch', async () => {
        // Seed a repo in the store so createBatch's repo check passes.
        const { addRepo } = await import('../server/store');
        const repo = addRepo({ name: 'r', path: '/tmp/does-not-matter' });
        const h = harness();
        const result = createBatch({
            repoId: repo.id,
            title: 'nightly sweep',
            tasks: [
                { title: 'fix a', message: 'fix a' },
                { title: '', message: 'fix b' },
            ],
            maxParallel: 2,
            ...h,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.batch.tasks.length).toBe(2);
        expect(result.batch.tasks[1].title).toBe('task 2');
        expect(h.created.length).toBe(2);
        expect(getBatch(result.batch.id)?.tasks[0].state).toBe('running');
    });
});

describe('scheduler', () => {
    test('runs tasks up to maxParallel and marks done on turn_completed', async () => {
        const { addRepo } = await import('../server/store');
        const repo = addRepo({ name: 'r', path: '/tmp/does-not-matter' });
        let resolveFirst!: () => void;
        const firstGate = new Promise<void>((r) => {
            resolveFirst = r;
        });
        const h = harness({
            startRun: async (input) => {
                // First task's run only starts after we let the gate go —
                // proving the cap holds before completion events arrive.
                if (input.message === 'task one') {
                    await firstGate;
                }
                return { ok: true };
            },
        });
        const result = createBatch({
            repoId: repo.id,
            title: 'b',
            tasks: [
                { title: 'one', message: 'task one' },
                { title: 'two', message: 'task two' },
            ],
            maxParallel: 1,
            ...h,
        });
        expect(result.ok).toBe(true);
        await settle(150);
        // Cap=1: only the first task started while it is still running.
        expect(h.started.length).toBe(1);
        resolveFirst();
        await settle(100);
        // First task completes, second starts, both complete.
        h.listeners.get(h.created[0])?.({ kind: 'turn_completed' });
        await settle(150);
        expect(h.started.length).toBe(2);
        h.listeners.get(h.created[1])?.({ kind: 'turn_completed' });
        await settle(150);
        const batch = result.ok ? result.batch : null;
        const fresh = batch ? getBatch(batch.id) : null;
        expect(fresh?.tasks.every((t) => t.state === 'done')).toBe(true);
    });

    test('turn_error marks the task failed with the error text', async () => {
        const { addRepo } = await import('../server/store');
        const repo = addRepo({ name: 'r', path: '/tmp/does-not-matter' });
        const h = harness();
        const result = createBatch({
            repoId: repo.id,
            title: 'b',
            tasks: [{ title: 'one', message: 'only' }],
            ...h,
        });
        await settle(100);
        h.listeners.get(h.created[0])?.({ kind: 'turn_error', text: 'kernel exploded' });
        await settle(100);
        const fresh = result.ok ? getBatch(result.batch.id) : null;
        expect(fresh?.tasks[0].state).toBe('failed');
        expect(fresh?.tasks[0].error).toBe('kernel exploded');
    });

    test('startRun failure marks the task failed without a session event', async () => {
        const { addRepo } = await import('../server/store');
        const repo = addRepo({ name: 'r', path: '/tmp/does-not-matter' });
        const h = harness({ startRun: async () => ({ ok: false, error: 'spawn failed' }) });
        const result = createBatch({
            repoId: repo.id,
            title: 'b',
            tasks: [{ title: 'one', message: 'only' }],
            ...h,
        });
        await settle(100);
        const fresh = result.ok ? getBatch(result.batch.id) : null;
        expect(fresh?.tasks[0].state).toBe('failed');
        expect(fresh?.tasks[0].error).toBe('spawn failed');
    });
});

describe('cancel + list', () => {
    test('cancelBatch stops pending tasks and listBatches summarizes counts', async () => {
        const { addRepo } = await import('../server/store');
        const repo = addRepo({ name: 'r', path: '/tmp/does-not-matter' });
        const h = harness();
        const result = createBatch({
            repoId: repo.id,
            title: 'b',
            tasks: [
                { title: 'one', message: 'a' },
                { title: 'two', message: 'c' },
            ],
            maxParallel: 1,
            ...h,
        });
        await settle(150);
        const cancel = cancelBatch(result.ok ? result.batch.id : '');
        expect(cancel.ok).toBe(true);
        const listed = listBatches();
        expect(listed.length).toBe(1);
        expect(listed[0].counts.cancelled).toBeGreaterThanOrEqual(1);
        expect(cancelBatch('nope').ok).toBe(false);
    });
});
