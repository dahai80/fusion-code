import { expect, spyOn, test } from 'bun:test';
import { handleAuthRequest } from '../server/authProxy';

async function login(upstream: Response) {
    const identity = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(async () => upstream, {
            preconnect() {
                throw new Error('Unexpected Identity preconnect');
            },
        })
    );
    const path = '/api/auth/login';
    try {
        return await handleAuthRequest(new Request(`http://code.test${path}`, { method: 'POST' }), path);
    } finally {
        identity.mockRestore();
    }
}

test('browser login keeps the access token out of the response body and upstream headers', async () => {
    const response = await login(
        Response.json(
            {
                access_token: 'synthetic.access',
                refresh_token: 'synthetic.refresh',
                expires_in: 60,
            },
            { headers: { 'x-upstream-payload': 'synthetic.refresh' } }
        )
    );
    expect(response?.status).toBe(200);
    expect(JSON.stringify(await response?.json()) === '{"ok":true}').toBe(true);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(response?.headers.has('x-upstream-payload')).toBe(false);
    expect(
        response?.headers.get('set-cookie') ===
            'fusion_identity_at=synthetic.access; Path=/; HttpOnly; SameSite=Lax; Max-Age=60'
    ).toBe(true);
});

test.each([
    ['null'],
    ['{}'],
    ['{'],
    ['{"access_token":42}'],
    ['{"access_token":""}'],
    ['{"access_token":"synthetic; HttpOnly"}'],
    ['{"access_token":"synthetic","expires_in":0}'],
])('rejects an unusable upstream login success (%#)', async (payload) => {
    const response = await login(new Response(payload, { headers: { 'Set-Cookie': 'synthetic=ignored' } }));
    expect(response?.status).toBe(502);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(response?.headers.has('set-cookie')).toBe(false);
    expect(JSON.stringify(await response?.json()) === '{"error":"invalid_identity_login"}').toBe(true);
});

test('preserves the Identity rejection status and body for ambiguous tenant login', async () => {
    const body = { detail: 'tenant_ambiguous' };
    const response = await login(Response.json(body, { status: 409 }));
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual(body);
    expect(response?.headers.has('set-cookie')).toBe(false);
});

test('normalizes a non-200 upstream login success to the client contract status', async () => {
    const response = await login(
        new Response('{"access_token":"synthetic.access","expires_in":60}', {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
        })
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('set-cookie')).toBe(
        'fusion_identity_at=synthetic.access; Path=/; HttpOnly; SameSite=Lax; Max-Age=60'
    );
});
