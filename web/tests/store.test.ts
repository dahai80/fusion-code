import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    __resetStoreForTest,
    addRepo,
    addTurnUsage,
    createSession,
    getPermissions,
    getSession,
    getSessionByKernelId,
    listRepos,
    listSessions,
    removeRepo,
    setPermissions,
    setSessionKernelId,
    upsertSession,
} from '../server/store';

const tempDirs: string[] = [];

beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'fcweb-store-'));
    tempDirs.push(dir);
    process.env.FUSION_CODE_WEB_DATA_DIR = dir;
    __resetStoreForTest();
});

afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    Reflect.deleteProperty(process.env, 'FUSION_CODE_WEB_DATA_DIR');
});

describe('store: repos', () => {
    test('add + list + remove', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        expect(listRepos().length).toBe(1);
        expect(listRepos()[0].name).toBe('demo');
        expect(removeRepo(repo.id)).toBe(true);
        expect(listRepos().length).toBe(0);
    });

    test('add same path twice updates instead of duplicating', () => {
        addRepo({ name: 'demo', path: '/tmp/demo' });
        const updated = addRepo({ name: 'renamed', path: '/tmp/demo' });
        expect(listRepos().length).toBe(1);
        expect(updated.name).toBe('renamed');
    });

    test('removing repo drops its sessions', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        expect(listSessions().length).toBe(1);
        removeRepo(repo.id);
        expect(listSessions().length).toBe(0);
    });
});

describe('store: sessions', () => {
    test('create session, link kernel id (web id stays stable)', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({
            title: 'fix login timeout',
            repoId: repo.id,
            branch: 'main',
            environment: 'default',
        });
        const webId = session.id;
        expect(webId).not.toContain('pending:');

        setPermissions(webId, 'allowlist', ['Read', 'Bash']);
        const kernelId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        setSessionKernelId(webId, kernelId);

        // Web id unchanged; kernel id linked for --resume + history.
        const linked = getSession(webId);
        expect(linked?.id).toBe(webId);
        expect(linked?.kernelSessionId).toBe(kernelId);
        expect(getSessionByKernelId(kernelId)?.id).toBe(webId);
        // permissions keyed by web id
        expect(getPermissions(webId).allowedTools).toEqual(['Read', 'Bash']);
    });

    test('status transitions persist', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        session.status = 'running';
        upsertSession(session);
        expect(getSession(session.id)?.status).toBe('running');
    });
});

describe('store: permissions defaults', () => {
    test('default is read-only allowlist', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        const perms = getPermissions(session.id);
        expect(perms.mode).toBe('allowlist');
        expect(perms.allowedTools).toEqual([
            'Read',
            'Glob',
            'Grep',
            'Edit',
            'MultiEdit',
            'Write',
            'NotebookEdit',
            'TodoWrite',
            'Bash',
        ]);
    });

    test('ask mode stored', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        setPermissions(session.id, 'ask', []);
        expect(getPermissions(session.id).mode).toBe('ask');
    });
});

describe('store: turn usage deltas', () => {
    test('cumulative cost stored as per-run deltas, tokens verbatim', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        const sid = session.id;

        // Run 1: session-cumulative cost 1.40, 256K input tokens (run total).
        addTurnUsage(sid, { at: 1, inputTokens: 256951, outputTokens: 27045, costUsd: 1.402, durationMs: 892000 });
        // Run 2: cost keeps growing via config restore (2.96); input is run
        // 2's own total (463K).
        addTurnUsage(sid, { at: 2, inputTokens: 463184, outputTokens: 51248, costUsd: 2.96, durationMs: 2457000 });
        // Run 3: cost grew again; tokens are run 3's own totals.
        addTurnUsage(sid, { at: 3, inputTokens: 106264, outputTokens: 1049, costUsd: 15.388, durationMs: 63000 });

        const usage = getSession(sid)?.usage ?? [];
        expect(usage.length).toBe(3);
        expect(usage[0].costUsd).toBeCloseTo(1.402);
        expect(usage[1].costUsd).toBeCloseTo(1.558); // 2.96 - 1.402
        expect(usage[2].costUsd).toBeCloseTo(12.428); // 15.388 - 2.96
        expect(usage[1].inputTokens).toBe(463184);
        expect(usage[2].inputTokens).toBe(106264);
        // Sum of deltas = the real total, not the inflated cumulative sum.
        const totalCost = usage.reduce((sum, u) => sum + u.costUsd, 0);
        expect(totalCost).toBeCloseTo(15.388);
    });

    test('cost decrease (kernel without restore) starts a new epoch', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        const sid = session.id;

        addTurnUsage(sid, { at: 1, inputTokens: 1000, outputTokens: 100, costUsd: 5.0, durationMs: 1000 });
        addTurnUsage(sid, { at: 2, inputTokens: 500, outputTokens: 50, costUsd: 0.5, durationMs: 1000 });

        const usage = getSession(sid)?.usage ?? [];
        expect(usage[1].costUsd).toBeCloseTo(0.5);
        expect(usage[1].inputTokens).toBe(500);
        const totalCost = usage.reduce((sum, u) => sum + u.costUsd, 0);
        expect(totalCost).toBeCloseTo(5.5);
    });

    test('legacy sessions seed the baseline from the last stored entry', () => {
        const repo = addRepo({ name: 'demo', path: '/tmp/demo' });
        const session = createSession({ title: 'task', repoId: repo.id, branch: 'main', environment: 'default' });
        const sid = session.id;
        // Simulate a pre-fix stored cumulative entry.
        const legacy = getSession(sid);
        legacy!.usage = [{ at: 1, inputTokens: 3187188, outputTokens: 199899, costUsd: 14.899, durationMs: 9800000 }];
        upsertSession(legacy!);

        addTurnUsage(sid, { at: 2, inputTokens: 106264, outputTokens: 1049, costUsd: 15.0, durationMs: 1000 });
        const usage = getSession(sid)?.usage ?? [];
        expect(usage.length).toBe(2);
        expect(usage[1].inputTokens).toBe(106264);
        expect(usage[1].costUsd).toBeCloseTo(0.101);
    });
});
