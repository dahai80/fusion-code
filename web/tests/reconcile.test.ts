import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Startup-reconciliation tests: crash recovery must (a) flip stale
// 'running' sessions to 'error' with an explicit turn_error event, and
// (b) identify — via parseOrphanedKernelPids — only true orphaned kernel
// processes (ppid 1 + kernel binary + stream-json signature).

let dataDir: string;

beforeEach(() => {
    dataDir = join(tmpdir(), `fc-reconcile-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dataDir, { recursive: true });
    process.env.FUSION_CODE_WEB_DATA_DIR = dataDir;
});

afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.FUSION_CODE_WEB_DATA_DIR;
});

const { parseOrphanedKernelPids, reconcileAfterRestart } = await import('../server/runner');
const store = await import('../server/store');

function seedRunningSession(): string {
    const repo = store.addRepo({ name: 'r1', path: '/tmp/r1' });
    const session = store.createSession({
        title: 'Running fixture',
        repoId: repo.id,
        branch: 'main',
        environment: 'default',
        isolateWorktree: false,
    });
    session.status = 'running';
    store.upsertSession(session);
    return session.id;
}

describe('parseOrphanedKernelPids', () => {
    const ps = [
        '  PID  PPID COMMAND',
        '    1     0 launchd',
        '  100     1 /path/fusion-code -p fix it --output-format stream-json --verbose',
        '  101     1 /path/fusion-code --version',
        '  102   999 /path/fusion-code -p fix it --output-format stream-json --verbose',
        '  103     1 /usr/bin/vim notes.txt --output-format stream-json',
        '  999     1 /path/fusion-code -p fix it --output-format stream-json --verbose',
    ].join('\n');

    test('matches only ppid=1 kernel procs with the stream-json signature', () => {
        const pids = parseOrphanedKernelPids(ps, '/path/fusion-code', 1234);
        expect(pids).toEqual([100, 999]);
    });

    test('never matches its own pid', () => {
        const pids = parseOrphanedKernelPids(ps, '/path/fusion-code', 100);
        expect(pids).toEqual([999]);
    });
});

describe('reconcileAfterRestart — stale session recovery', () => {
    test('flips running sessions to error and emits turn_error', () => {
        const sessionId = seedRunningSession();

        const result = reconcileAfterRestart();

        expect(result.recoveredSessions).toBe(1);
        const stored = store.getSession(sessionId);
        expect(stored?.status).toBe('error');

        // The event log carries the explicit failure so the UI shows it.
        const events = readFileSync(join(dataDir, 'events', `${sessionId}.jsonl`), 'utf-8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { kind: string; text?: string });
        const last = events[events.length - 1];
        expect(last.kind).toBe('turn_error');
        expect(last.text).toContain('server restarted mid-run');
    });

    test('leaves idle and error sessions untouched', () => {
        const repo = store.addRepo({ name: 'r2', path: '/tmp/r2' });
        const idle = store.createSession({
            title: 'Idle fixture',
            repoId: repo.id,
            branch: 'main',
            environment: 'default',
            isolateWorktree: false,
        });

        const result = reconcileAfterRestart();
        expect(result.recoveredSessions).toBe(0);
        expect(store.getSession(idle.id)?.status).toBe('idle');
    });

    test('kills orphaned kernel procs (real reparented subprocess)', async () => {
        // Simulate the crash orphan: a long-lived process whose parent shell
        // exits, reparenting it to pid 1. Its command line carries the kernel
        // binary path + stream-json signature, exactly like a real kernel run.
        const sim = join(dataDir, 'orphan-sim.ts');
        const { writeFileSync } = await import('node:fs');
        writeFileSync(sim, `setInterval(() => {}, 1000);\n`);
        const kernelBinary = join(import.meta.dir, '..', '..', 'fusion-code');
        Bun.spawnSync([
            '/bin/sh',
            '-c',
            `nohup bun "${sim}" --output-format stream-json "${kernelBinary}" >/dev/null 2>&1 & exit 0`,
        ]);

        // Wait until the sim is orphaned (ppid 1).
        let orphanPid = -1;
        for (let i = 0; i < 50; i++) {
            const ps = Bun.spawnSync(['/bin/ps', '-eo', 'pid,ppid,command']).stdout.toString();
            for (const line of ps.split('\n')) {
                if (!line.includes(sim)) continue;
                const m = line.trim().match(/^(\d+)\s+(\d+)\s+/);
                if (m && m[2] === '1') orphanPid = Number(m[1]);
            }
            if (orphanPid > 0) break;
            await new Promise((r) => setTimeout(r, 100));
        }
        expect(orphanPid).toBeGreaterThan(0);

        const result = reconcileAfterRestart();
        expect(result.killedOrphans).toBeGreaterThanOrEqual(1);

        // Give SIGTERM a beat, then confirm the process is gone.
        await new Promise((r) => setTimeout(r, 300));
        let alive = false;
        try {
            process.kill(orphanPid, 0);
            alive = true;
        } catch {
            /* gone — expected */
        }
        expect(alive).toBe(false);
    });
});
