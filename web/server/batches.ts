import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logWarn } from './config';
import { getRepo } from './store';

// Epic #531 P2-2: batch-parallel workbench backend. A batch fans one repo's
// task list out to N isolated-worktree sessions; a concurrency-capped
// scheduler starts each task's run and marks it done/failed from the run
// events. No new kernel surface — everything rides the existing session/run
// infra (runner.startRun + runner.subscribe).

export type BatchTaskState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export type BatchTask = {
    id: string;
    sessionId: string;
    title: string;
    message: string;
    state: BatchTaskState;
    error?: string;
};

export type Batch = {
    id: string;
    repoId: string;
    title: string;
    createdAt: string;
    maxParallel: number;
    tasks: BatchTask[];
};

export type BatchSummary = {
    id: string;
    repoId: string;
    title: string;
    createdAt: string;
    maxParallel: number;
    counts: Record<'pending' | 'running' | 'done' | 'failed' | 'cancelled', number>;
};

function configDir(): string {
    return process.env.FUSION_CODE_CONFIG_DIR ?? join(homedir(), '.fusion-code');
}

function batchesDir(): string {
    return join(configDir(), 'batches');
}

function batchPath(id: string): string {
    return join(batchesDir(), `${id}.json`);
}

function readBatch(id: string): Batch | null {
    try {
        return JSON.parse(readFileSync(batchPath(id), 'utf8')) as Batch;
    } catch {
        return null;
    }
}

function writeBatch(batch: Batch): void {
    mkdirSync(batchesDir(), { recursive: true });
    writeFileSync(batchPath(batch.id), JSON.stringify(batch, null, 4));
}

export function listBatches(): BatchSummary[] {
    if (!existsSync(batchesDir())) return [];
    return readdirSync(batchesDir())
        .filter((f) => f.endsWith('.json'))
        .map((f) => readBatch(f.slice(0, -5)))
        .filter((b): b is Batch => b !== null)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(summarize);
}

function summarize(batch: Batch): BatchSummary {
    const counts = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const task of batch.tasks) counts[task.state]++;
    return {
        id: batch.id,
        repoId: batch.repoId,
        title: batch.title,
        createdAt: batch.createdAt,
        maxParallel: batch.maxParallel,
        counts,
    };
}

export function getBatch(id: string): Batch | null {
    return readBatch(id);
}

// In-memory schedulers, one per active batch. Keyed by batch id; the
// pump() loop launches pending tasks while running < maxParallel.
const schedulers = new Map<string, { active: number }>();

export function createBatch(input: {
    repoId: string;
    title: string;
    tasks: Array<{ title: string; message: string }>;
    model?: string;
    maxParallel?: number;
    createSession: (input: { title: string; repoId: string; isolateWorktree: boolean; model?: string }) => {
        id: string;
    };
    startRun: (input: { sessionId: string; message: string; model?: string }) => Promise<{
        ok: boolean;
        error?: string;
    }>;
    subscribe: (sessionId: string, fn: (event: { kind: string; text?: string }) => void) => () => void;
}): { ok: true; batch: Batch } | { ok: false; error: string } {
    if (!input.repoId) return { ok: false, error: 'repoId required' };
    if (!getRepo(input.repoId)) return { ok: false, error: `repoId does not exist: ${input.repoId}` };
    const tasks = (input.tasks ?? []).filter((t) => String(t.message ?? '').trim().length > 0);
    if (tasks.length === 0) return { ok: false, error: 'at least one task message required' };
    const maxParallel = Math.max(1, Math.min(8, Math.floor(input.maxParallel ?? 3)));
    const id = randomUUID().slice(0, 8);
    const batchTasks: BatchTask[] = tasks.map((t, i) => {
        const title = String(t.title ?? '').trim() || `task ${i + 1}`;
        const session = input.createSession({
            title: `[batch ${id}] ${title}`,
            repoId: input.repoId,
            isolateWorktree: true,
            model: input.model || undefined,
        });
        return {
            id: randomUUID().slice(0, 8),
            sessionId: session.id,
            title,
            message: String(t.message).trim(),
            state: 'pending',
        };
    });
    const batch: Batch = {
        id,
        repoId: input.repoId,
        title: String(input.title ?? '').trim() || `batch ${id}`,
        createdAt: new Date().toISOString(),
        maxParallel,
        tasks: batchTasks,
    };
    writeBatch(batch);
    schedulers.set(id, { active: 0 });
    // Async pump — createBatch returns immediately with the batch record.
    void pump(id, input.startRun, input.subscribe);
    return { ok: true, batch };
}

function pump(
    batchId: string,
    startRun: (input: { sessionId: string; message: string; model?: string }) => Promise<{
        ok: boolean;
        error?: string;
    }>,
    subscribe: (sessionId: string, fn: (event: { kind: string; text?: string }) => void) => () => void
): Promise<void> {
    return new Promise((resolve) => {
        const step = (): void => {
            const batch = readBatch(batchId);
            if (!batch) {
                schedulers.delete(batchId);
                resolve();
                return;
            }
            const running = batch.tasks.filter((t) => t.state === 'running').length;
            const next = batch.tasks.find((t) => t.state === 'pending');
            if (!next && running === 0) {
                schedulers.delete(batchId);
                resolve();
                return;
            }
            if (!next || running >= batch.maxParallel) return;
            launchTask(batch, next, startRun, subscribe, step);
            // Re-check after launching (synchronous state update lets the next
            // step slot more tasks in without waiting for a completion).
            setTimeout(step, 0);
        };
        step();
    });
}

function launchTask(
    batch: Batch,
    task: BatchTask,
    startRun: (input: { sessionId: string; message: string; model?: string }) => Promise<{
        ok: boolean;
        error?: string;
    }>,
    subscribe: (sessionId: string, fn: (event: { kind: string; text?: string }) => void) => () => void,
    onSlot: () => void
): void {
    task.state = 'running';
    writeBatch(batch);
    const sched = schedulers.get(batch.id);
    if (sched) sched.active++;
    const finish = (state: 'done' | 'failed', error?: string): void => {
        const fresh = readBatch(batch.id);
        if (fresh) {
            const t = fresh.tasks.find((x) => x.id === task.id);
            if (t && t.state === 'running') {
                t.state = state;
                if (error) t.error = error;
                writeBatch(fresh);
            }
        }
        if (sched) sched.active--;
        onSlot();
    };
    void startRun({ sessionId: task.sessionId, message: task.message, model: undefined })
        .then((result) => {
            if (result.ok) {
                const unsubscribe = subscribe(task.sessionId, (event) => {
                    if (event.kind === 'turn_completed') {
                        unsubscribe();
                        finish('done');
                    } else if (event.kind === 'turn_error') {
                        unsubscribe();
                        finish('failed', event.text);
                    }
                });
            } else {
                finish('failed', result.error);
            }
        })
        .catch((err) => {
            logWarn(`batch ${batch.id} task ${task.id} start failed: ${err}`);
            finish('failed', String(err));
        });
}

export function cancelBatch(id: string): { ok: boolean; error?: string } {
    const batch = readBatch(id);
    if (!batch) return { ok: false, error: 'batch not found' };
    let changed = false;
    for (const task of batch.tasks) {
        if (task.state === 'pending' || task.state === 'running') {
            task.state = 'cancelled';
            changed = true;
        }
    }
    if (changed) writeBatch(batch);
    schedulers.delete(id);
    return { ok: true };
}
