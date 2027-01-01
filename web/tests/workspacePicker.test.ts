import { expect, test } from 'bun:test';
import { requestLogin } from '../src/auth';
import { workspaceDiscovery } from '../src/workspace';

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
