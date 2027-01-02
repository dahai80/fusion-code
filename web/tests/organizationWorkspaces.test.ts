import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleAuthRequest } from '../server/authProxy';

const path = '/api/organization/workspaces';
const cookie = 'fusion_identity_at=synthetic-session';
const loopback = 'http://127.0.0.1:9';
const grant = { tenant_id: 'tenant-a', sub: 'member-a', role: 'viewer', workspace_id: 'workspace-z' };
const principal = () => ({
    schema: 'principal.v1',
    tenant_id: grant.tenant_id,
    sub: grant.sub,
    role: grant.role,
    exp: Math.floor(Date.now() / 1000) + 60,
    scopes: ['tasks:read'],
});
const proxies = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const envKeys = [
    'FUSION_CODE_WORKSPACE_GRANTS_FILE',
    'FUSION_CODE_REPOSITORY_GRANTS_FILE',
    'FUSION_IDENTITY_URL',
    'FUSION_IDENTITY_SERVICE_TOKEN',
    ...proxies,
];
let savedEnv: (string | undefined)[];
let temp: string;
let policy: string;
let repoPolicy: string;
let identity: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;

function identityReply(response: () => Response): typeof fetch {
    return Object.assign(async () => response(), {
        preconnect() {
            throw new Error('Unexpected Identity preconnect');
        },
    });
}

function writeGrants(...grants: unknown[]): void {
    writeFileSync(policy, JSON.stringify({ schema: 'workspace-grants.v1', grants }));
}

function discover(headers: HeadersInit = { cookie }, query = '', method = 'GET') {
    return handleAuthRequest(new Request(`http://code.test${path}${query}`, { headers, method }), path);
}

beforeEach(() => {
    savedEnv = envKeys.map((key) => process.env[key]);
    for (const key of proxies) delete process.env[key];
    temp = mkdtempSync(join(tmpdir(), 'workspace-grants-'));
    policy = join(temp, 'grants.json');
    process.env.FUSION_CODE_WORKSPACE_GRANTS_FILE = policy;
    repoPolicy = join(temp, 'repositories.json');
    process.env.FUSION_CODE_REPOSITORY_GRANTS_FILE = repoPolicy;
    process.env.FUSION_IDENTITY_URL = loopback;
    process.env.FUSION_IDENTITY_SERVICE_TOKEN = 'unused-synthetic-service-value';
    writeGrants(grant);
    identity = spyOn(globalThis, 'fetch').mockImplementation(identityReply(() => Response.json(principal())));
});

afterEach(() => {
    identity.mockRestore();
    for (const [i, key] of envKeys.entries()) {
        const previous = savedEnv[i];
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
    }
    rmSync(temp, { recursive: true, force: true });
});

test('discloses only sorted unique workspace IDs for the exact principal', async () => {
    writeGrants(
        grant,
        { ...grant, workspace_id: 'workspace-a' },
        grant,
        { ...grant, tenant_id: 'tenant-b', workspace_id: 'foreign-tenant' },
        { ...grant, sub: 'member-b', workspace_id: 'foreign-member' },
        { ...grant, role: 'operator', workspace_id: 'foreign-role' }
    );
    const response = await discover({ cookie: `other=1; ${cookie}`, 'user-agent': 'synthetic-browser' });
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.json()).toEqual({
        schema: 'workspaces.v1',
        organization_id: 'tenant-a',
        workspace_ids: ['workspace-a', 'workspace-z'],
    });
    expect(identity).toHaveBeenCalledTimes(1);
    const [url, options] = identity.mock.calls[0];
    expect(String(url)).toBe(`${loopback}/api/v1/auth/principal`);
    expect(options?.method).toBe('GET');
    expect(options?.redirect).toBe('error');
    expect(options?.cache).toBe('no-store');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(options?.headers).keys()]).toEqual(['authorization']);
    expect(new Headers(options?.headers).get('authorization') === 'Bearer synthetic-session').toBe(true);
});

test.each([
    [{}, '', 'GET', 401],
    [{ cookie: `${cookie}; ${cookie}` }, '', 'GET', 401],
    [{ cookie: `${cookie}, ${cookie}` }, '', 'GET', 401],
    [{ cookie, authorization: 'Bearer ignored' }, '', 'GET', 400],
    [{ cookie, 'x-workspace-id': 'workspace-b' }, '', 'GET', 400],
    [{ cookie, 'x-forwarded-user': 'member-b' }, '', 'GET', 400],
    [{ cookie, 'x-user': 'member-b' }, '', 'GET', 400],
    [{ cookie }, '?organization_id=tenant-b', 'GET', 400],
    [{ cookie }, '', 'POST', 405],
] as const)('rejects an invalid request before contacting Identity (%#)', async (headers, query, method, status) => {
    const response = await discover(headers, query, method);
    expect(response?.status).toBe(status);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(identity).not.toHaveBeenCalled();
});

test('accepts the identity headers fusion-gateway stamps on proxied requests', async () => {
    // Gateway-injected identity context is not a selector injection attempt;
    // the spoofed values must be ignored — the response derives from the
    // session's Identity principal, not from any request header.
    const response = await discover({
        cookie,
        'x-tenant-id': 'spoofed-tenant',
        'x-fusion-tenant-id': 'spoofed-tenant',
        'x-fusion-tenant': 'spoofed-tenant',
        'x-fusion-shell-user': 'spoofed-user',
    });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
        schema: 'workspaces.v1',
        organization_id: 'tenant-a',
        workspace_ids: ['workspace-z'],
    });
});

test.each([
    [{ schema: 'principal.v2' }, 502],
    [{ tenant_id: ' tenant-a' }, 502],
    [{ sub: null }, 502],
    [{ exp: '9999999999' }, 502],
    [{ exp: Math.floor(Date.now() / 1000) - 1 }, 401],
    [{ exp: Math.floor(Date.now() / 1000) + 60.5 }, 502],
    [{ scopes: ['tasks:read', false] }, 502],
    [{ scopes: ['tasks:write'] }, 403],
    [{ role: 'admin' }, 403],
    [{ extra: true }, 502],
] as const)('rejects an invalid or unauthorized principal (%#)', async (override, status) => {
    identity.mockImplementation(identityReply(() => Response.json({ ...principal(), ...override })));
    expect((await discover())?.status).toBe(status);
});

test('reauthorizes each request and does not fall back when policy or membership changes', async () => {
    identity.mockImplementation(identityReply(() => Response.json({ ...principal(), role: 'operator' })));
    writeGrants({ ...grant, role: 'operator' });
    expect((await discover())?.status).toBe(200);
    writeGrants();
    expect((await discover())?.status).toBe(403);
    writeGrants({ ...grant, role: 'operator' });
    identity.mockImplementation(identityReply(() => new Response(null, { status: 403 })));
    expect((await discover())?.status).toBe(403);
    expect(identity).toHaveBeenCalledTimes(3);
});

test('fails closed on absent or malformed policy even with an authorized principal', async () => {
    writeGrants(grant, { ...grant, workspace_id: null });
    expect((await discover())?.status).toBe(503);
    writeFileSync(policy, 'invalid json');
    expect((await discover())?.status).toBe(503);
    rmSync(policy);
    expect((await discover())?.status).toBe(503);
    delete process.env.FUSION_CODE_WORKSPACE_GRANTS_FILE;
    expect((await discover())?.status).toBe(503);
});

test('rejects oversized workspace selectors and oversized workspace grants', async () => {
    const oversized = 'w'.repeat(129);
    expect((await repositories(`?workspace_id=${oversized}`))?.status).toBe(400);
    expect(identity).not.toHaveBeenCalled();
    writeGrants({ ...grant, workspace_id: oversized });
    expect((await discover())?.status).toBe(503);
});

test('fails closed when the grants file is a symlink or world-writable', async () => {
    chmodSync(policy, 0o666);
    expect((await discover())?.status).toBe(503);
    chmodSync(policy, 0o644);
    const link = join(temp, 'grants-link.json');
    symlinkSync(policy, link);
    process.env.FUSION_CODE_WORKSPACE_GRANTS_FILE = link;
    expect((await discover())?.status).toBe(503);
});

test('fails closed on Identity redirect, malformed body, and upstream failure', async () => {
    for (const response of [
        new Response(null, { status: 302 }),
        new Response('{'),
        new Response(null, { status: 500 }),
    ]) {
        identity.mockImplementationOnce(identityReply(() => response));
        expect((await discover())?.status).toBe(502);
    }
});

test('does not send the session through an environment HTTP proxy', async () => {
    process.env.HTTP_PROXY = 'http://proxy.example.test';
    expect((await discover())?.status).toBe(502);
    expect(identity).not.toHaveBeenCalled();
});

test('never sends a session bearer to a non-loopback Identity URL', async () => {
    process.env.FUSION_IDENTITY_URL = 'https://127.0.0.1.example.test';
    expect((await discover())?.status).toBe(502);
    expect(identity).not.toHaveBeenCalled();
});

function repositories(query = '?workspace_id=workspace-z', headers: HeadersInit = { cookie }, method = 'GET') {
    const route = '/api/organization/repositories';
    return handleAuthRequest(new Request(`http://code.test${route}${query}`, { headers, method }), route);
}

const repoGrant = { ...grant, repository_id: 'repo-Z_0' };

function writeRepoGrants(...grants: unknown[]): void {
    writeFileSync(repoPolicy, JSON.stringify({ schema: 'repository-grants.v1', grants }));
}

test('returns only sorted unique IDs granted to the exact principal and workspace', async () => {
    writeRepoGrants(
        repoGrant,
        { ...repoGrant, repository_id: 'a'.repeat(128) },
        repoGrant,
        { ...repoGrant, workspace_id: 'workspace-other', repository_id: 'foreign-workspace' },
        { ...repoGrant, tenant_id: 'tenant-b', repository_id: 'foreign-tenant' },
        { ...repoGrant, sub: 'member-b', repository_id: 'foreign-member' },
        { ...repoGrant, role: 'operator', repository_id: 'foreign-role' }
    );
    const response = await repositories();
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.json()).toEqual({
        schema: 'repositories.v1',
        organization_id: 'tenant-a',
        workspace_id: 'workspace-z',
        repository_ids: ['a'.repeat(128), 'repo-Z_0'],
    });
});

test.each([
    ['', { cookie }, 'GET', 400],
    ['?workspace_id=', { cookie }, 'GET', 400],
    ['?workspace_id=%20', { cookie }, 'GET', 400],
    ['?workspace_id=workspace-z&workspace_id=workspace-z', { cookie }, 'GET', 400],
    ['?workspace_id=workspace-z&repository_id=foreign', { cookie }, 'GET', 400],
    ['?workspace_id=workspace-z', { cookie, 'x-repository-id': 'foreign' }, 'GET', 400],
    ['?workspace_id=workspace-z', { cookie, x_tenant_id: 'foreign' }, 'GET', 400],
    ['?workspace_id=workspace-z', { cookie, 'x-workspace-id': 'foreign' }, 'GET', 400],
    ['?workspace_id=workspace-z', { cookie: `${cookie}; ${cookie}` }, 'GET', 401],
    ['?workspace_id=workspace-z', {}, 'GET', 401],
    ['?workspace_id=workspace-z', { cookie }, 'POST', 405],
] as const)(
    'rejects repository requests with unsupported inputs before Identity (%#)',
    async (query, headers, method, status) => {
        const response = await repositories(query, headers, method);
        expect(response?.status).toBe(status);
        expect(response?.headers.get('cache-control')).toBe('no-store');
        expect(identity).not.toHaveBeenCalled();
    }
);

test('reauthorizes workspace grants, repository grants and the principal on each read', async () => {
    writeRepoGrants(repoGrant);
    expect((await repositories('?workspace_id=workspace-other'))?.status).toBe(403);
    expect((await repositories())?.status).toBe(200);
    writeRepoGrants();
    const empty = await repositories();
    expect(empty?.status).toBe(200);
    expect((await empty?.json()).repository_ids).toEqual([]);
    writeRepoGrants(repoGrant);
    writeGrants();
    expect((await repositories())?.status).toBe(403);
    writeGrants(grant);
    identity.mockImplementation(identityReply(() => Response.json({ ...principal(), exp: 0 })));
    expect((await repositories())?.status).toBe(401);
    expect(identity).toHaveBeenCalledTimes(5);
});

test('unavailable or malformed repository policy never returns an empty or partial grant list', async () => {
    expect((await repositories())?.status).toBe(503);
    writeRepoGrants(repoGrant);
    process.env.FUSION_CODE_REPOSITORY_GRANTS_FILE = 'repositories.json';
    expect((await repositories())?.status).toBe(503);
    process.env.FUSION_CODE_REPOSITORY_GRANTS_FILE = repoPolicy;
    for (const repository_id of ['', 'a'.repeat(129), '../repo', 'a/b', 'https://example.test', 'repoé', 'repo\n']) {
        writeRepoGrants(repoGrant, { ...repoGrant, repository_id });
        expect((await repositories())?.status).toBe(503);
    }
    writeRepoGrants(repoGrant, { ...repoGrant, path: '/tmp/not-a-repository-grant' });
    expect((await repositories())?.status).toBe(503);
    writeFileSync(repoPolicy, JSON.stringify({ schema: 'repository-grants.v2', grants: [repoGrant] }));
    expect((await repositories())?.status).toBe(503);
});
