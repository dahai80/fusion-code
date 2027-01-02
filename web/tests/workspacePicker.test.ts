import { expect, mock, test } from 'bun:test';
import { requestLogin } from '../src/auth';
import { repositoryDiscovery, workspaceDiscovery } from '../src/workspace';

const repositories = (overrides: Record<string, unknown> = {}) =>
    Response.json({
        schema: 'repositories.v1',
        organization_id: 'alpha',
        workspace_id: 'one',
        repository_ids: ['repo_1'],
        ...overrides,
    });

test('repository discovery sends exactly one encoded workspace selector', async () => {
    const selected = 'team&workspace_id=other';
    const states: unknown[] = [];
    const reader = repositoryDiscovery(
        (state) => states.push(state),
        async (url, options) => {
            expect(url).toBe('/api/organization/repositories?workspace_id=team%26workspace_id%3Dother');
            expect(options.cache).toBe('no-store');
            return repositories({ workspace_id: selected });
        }
    );
    await reader.refresh('alpha', selected);
    expect(states).toEqual([{ kind: 'ready', ids: ['repo_1'] }]);
});

test.each([
    ['wrong schema', { schema: 'workspaces.v1' }],
    ['different organization', { organization_id: 'beta' }],
    ['different workspace', { workspace_id: 'two' }],
    ['duplicate IDs', { repository_ids: ['repo_1', 'repo_1'] }],
    ['path-like ID', { repository_ids: ['dir/repo'] }],
    ['non-ASCII ID', { repository_ids: ['répo'] }],
    ['empty ID', { repository_ids: [''] }],
    ['oversized ID', { repository_ids: ['a'.repeat(129)] }],
    ['unexpected field', { path: '/fixture/path' }],
] as const)('rejects repository responses with %s', async (_label, patch) => {
    const states: unknown[] = [];
    const reader = repositoryDiscovery(
        (state) => states.push(state),
        async () => repositories(patch)
    );
    await reader.refresh('alpha', 'one');
    expect(states).toEqual([{ kind: 'unavailable' }]);
});

test('distinguishes repository empty, expired, denied and unavailable after a refresh', async () => {
    const states: unknown[] = [];
    const responses = [
        repositories(),
        repositories({ repository_ids: [] }),
        ...[401, 403, 503, 201].map((status) => new Response(null, { status })),
    ];
    const reader = repositoryDiscovery(
        (state) => states.push(state),
        async () => responses.shift()!
    );
    for (let count = responses.length; count > 0; count--) await reader.refresh('alpha', 'one');
    expect(states).toEqual([
        { kind: 'ready', ids: ['repo_1'] },
        { kind: 'ready', ids: [] },
        { kind: 'guest' },
        { kind: 'denied' },
        { kind: 'unavailable' },
        { kind: 'unavailable' },
    ]);
});

test('repository cancellation aborts old requests and ignores late results even if fetch resolves', async () => {
    const states: unknown[] = [];
    const pending: Array<{ signal: AbortSignal | null | undefined; resolve: (response: Response) => void }> = [];
    const reader = repositoryDiscovery(
        (state) => states.push(state),
        (_url, options) => new Promise((resolve) => pending.push({ signal: options.signal, resolve }))
    );
    const old = reader.refresh('alpha', 'one');
    const selected = reader.refresh('alpha', 'two');
    expect(pending[0].signal?.aborted).toBe(true);
    pending[1].resolve(repositories({ workspace_id: 'two', repository_ids: ['current-2'] }));
    await selected;
    pending[0].resolve(repositories());
    await old;
    const hidden = reader.refresh('alpha', 'two');
    reader.cancel();
    expect(pending[2].signal?.aborted).toBe(true);
    pending[2].resolve(repositories({ workspace_id: 'two' }));
    await hidden;
    const delayed = reader.refresh('alpha', 'two');
    const revoked = reader.refresh('alpha', 'two');
    expect(pending[3].signal?.aborted).toBe(true);
    pending[4].resolve(new Response(null, { status: 403 }));
    await revoked;
    pending[3].resolve(repositories({ workspace_id: 'two' }));
    await delayed;
    expect(states).toEqual([{ kind: 'ready', ids: ['current-2'] }, { kind: 'denied' }]);
});

const available = (organization_id = 'alpha') =>
    Response.json({ schema: 'workspaces.v1', organization_id, workspace_ids: ['one', 'two'] });

test('returns both server-provided memberships and resubmits the selected tenant', async () => {
    const tenants = [
        { tenant_id: 'alpha', display_name: 'Alpha' },
        { tenant_id: 'beta', display_name: 'Beta' },
    ];
    const request = async (url: string, options: RequestInit) => {
        expect(url).toBe('/api/auth/login');
        const body = JSON.parse(String(options.body));
        if (!Object.hasOwn(body, 'tenant_id')) {
            return Response.json({ detail: { error: 'tenant_ambiguous', tenants } }, { status: 409 });
        }
        expect(body.tenant_id).toBe('beta');
        return Response.json({ ok: true });
    };
    expect(await requestLogin('test-user', 'test-password', undefined, request)).toEqual({ ok: false, tenants });
    expect(await requestLogin('test-user', 'test-password', 'beta', request)).toEqual({ ok: true });
});

test.each([
    ['malformed JSON', 200, '{'],
    ['false success flag', 200, '{"ok":false}'],
    ['extra fields', 200, '{"ok":true,"extra":1}'],
    ['non-200 success status', 201, '{"ok":true}'],
] as const)('rejects login success with %s', async (_description, status, body) => {
    const response = new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
    expect(await requestLogin('user', 'test-password', undefined, async () => response)).toEqual({ ok: false });
});

test('consumes the exact login acknowledgment before reporting success', async () => {
    const response = Response.json({ ok: true });
    expect(await requestLogin('user', 'test-password', undefined, async () => response)).toEqual({ ok: true });
    expect(response.bodyUsed).toBe(true);
});

test('does not surface an ambiguous challenge with duplicate IDs', async () => {
    const tenant = { tenant_id: 'alpha', display_name: 'Alpha' };
    expect(
        await requestLogin('user', 'test-password', undefined, async () =>
            Response.json({ detail: { error: 'tenant_ambiguous', tenants: [tenant, tenant] } }, { status: 409 })
        )
    ).toEqual({ ok: false });
});

test('distinguishes guest, denied and unavailable without accepting unauthorized IDs', async () => {
    for (const [status, expected] of [
        [401, 'guest'],
        [403, 'denied'],
        [503, 'unavailable'],
        [201, 'unavailable'],
    ] as const) {
        const states: string[] = [];
        const discovery = workspaceDiscovery(
            (state) => states.push(state.kind),
            async () =>
                Response.json({ schema: 'workspaces.v1', organization_id: 'alpha', workspace_ids: ['one'] }, { status })
        );
        await discovery.refresh();
        expect(states).toEqual(['checking', expected]);
    }
});

test('ignores out-of-order results and clears discovery on revocation or logout', async () => {
    const states: string[] = [];
    const pending: Array<(response: Response) => void> = [];
    const discovery = workspaceDiscovery(
        (state) => states.push(state.kind),
        (url, options) => {
            expect(url).toBe('/api/organization/workspaces');
            expect(options.cache).toBe('no-store');
            return new Promise((resolve) => pending.push(resolve));
        }
    );
    const old = discovery.refresh();
    const current = discovery.refresh();
    pending[1](available());
    await current;
    pending[0](available('beta'));
    await old;
    const revoked = discovery.refresh(false);
    pending[2](new Response(null, { status: 403 }));
    await revoked;
    const loggingOut = discovery.refresh();
    discovery.clear();
    pending[3](available());
    await loggingOut;
    expect(states).toEqual(['checking', 'checking', 'ready', 'denied', 'checking', 'checking']);
});

test('workspace refresh works without newer AbortSignal static methods', async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    try {
        const states: string[] = [];
        const reader = workspaceDiscovery(
            (state) => states.push(state.kind),
            async () => available()
        );
        await reader.refresh();
        expect(states).toEqual(['checking', 'ready']);
    } finally {
        if (original) Object.defineProperty(AbortSignal, 'any', original);
        else Reflect.deleteProperty(AbortSignal, 'any');
    }
});

test('does not replace a discovered organization with a changed session', async () => {
    const states: string[] = [];
    let organization = 'alpha';
    const discovery = workspaceDiscovery(
        (state) => states.push(state.kind),
        async () => available(organization)
    );
    await discovery.refresh();
    organization = 'beta';
    await discovery.refresh(false);
    expect(states).toEqual(['checking', 'ready', 'denied']);
});

test('repository discovery resolves the request through API_BASE', async () => {
    mock.module('../src/api', () => ({ API_BASE: '/shell/fusion-code' }));
    const mod = await import('../src/workspace');
    const urls: string[] = [];
    const reader = mod.repositoryDiscovery(
        () => {},
        async (url: string) => {
            urls.push(url);
            return new Response(null, { status: 503 });
        }
    );
    await reader.refresh('alpha', 'one');
    mock.restore();
    expect(urls[0]).toBe('/shell/fusion-code/api/organization/repositories?workspace_id=one');
});
