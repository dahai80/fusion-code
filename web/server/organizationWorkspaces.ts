import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { log, logWarn } from './config';

const selectorHeader =
    /(?:^|-)(?:auth|authorization|identity|principal|tenant|organization|org|workspace|subject|roles?|scopes?|user)(?:-|$)/;

// fusion-gateway stamps these on every authenticated proxied request
// (verified tenant context, see gateway internal/adapter/provider.go and
// internal/shell/proxy.go). They are identity context, not a selector
// injection attempt; this route never forwards request headers to Identity
// (it sends only the session bearer), so a direct client spoofing them
// gains nothing — they are ignored below.
const gatewayIdentityHeaders = new Set([
    'x-tenant-id',
    'x-fusion-tenant-id',
    'x-fusion-tenant',
    'x-fusion-shell-user',
]);

function sessionBearer(req: Request, name: string): string | null {
    const header = req.headers.get('cookie');
    if (!header || header.includes(',')) return null;
    const matches = header
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.split('=')[0].trim() === name);
    if (matches.length !== 1 || !matches[0].startsWith(`${name}=`)) return null;
    const token = matches[0].slice(name.length + 1);
    return /^[-A-Za-z0-9._~+/]+=*$/.test(token) ? token : null;
}

function denied(error: string, status: number): Response {
    logWarn(`organization workspaces: ${error}`);
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (status === 405) headers.set('Allow', 'GET');
    return Response.json({ error }, { status, headers });
}

function exactFields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}

function identifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && !/[\s\p{Cc}]/u.test(value);
}

function principalUrl(base: string): URL {
    const url = new URL(base);
    if (
        !['http:', 'https:'].includes(url.protocol) ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
    )
        throw new Error('invalid_identity_url');
    return new URL('/api/v1/auth/principal', url);
}

async function readWorkspaceIds(tenant: string, sub: string, role: string): Promise<string[]> {
    const path = process.env.FUSION_CODE_WORKSPACE_GRANTS_FILE;
    if (!path || !isAbsolute(path)) throw new Error('missing_workspace_policy');
    const policy: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (
        !exactFields(policy, ['schema', 'grants']) ||
        policy.schema !== 'workspace-grants.v1' ||
        !Array.isArray(policy.grants)
    )
        throw new Error('invalid_workspace_policy');

    const ids = new Set<string>();
    for (const grant of policy.grants as unknown[]) {
        if (
            !exactFields(grant, ['tenant_id', 'sub', 'role', 'workspace_id']) ||
            !identifier(grant.tenant_id) ||
            !identifier(grant.sub) ||
            !identifier(grant.workspace_id) ||
            (grant.role !== 'viewer' && grant.role !== 'operator')
        )
            throw new Error('invalid_workspace_grant');
        if (grant.tenant_id === tenant && grant.sub === sub && grant.role === role) ids.add(grant.workspace_id);
    }
    return [...ids].sort();
}

export async function handleOrganizationWorkspaces(
    req: Request,
    cookieName: string,
    identityBase: string
): Promise<Response> {
    if (req.method !== 'GET') return denied('method_not_allowed', 405);
    if (
        new URL(req.url).search ||
        [...req.headers.keys()].some(
            (name) => name !== 'user-agent' && !gatewayIdentityHeaders.has(name) && selectorHeader.test(name)
        )
    ) {
        return denied('unexpected_selector', 400);
    }
    const token = sessionBearer(req, cookieName);
    if (!token) return denied('session_required', 401);

    if (Object.keys(process.env).some((key) => /^(?:https?|all)_proxy$/i.test(key) && process.env[key])) {
        return denied('identity_proxy_not_allowed', 502);
    }

    let principal: unknown;
    try {
        const response = await fetch(principalUrl(identityBase), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(2000),
        });
        if (response.status === 401) return denied('session_rejected', 401);
        if (response.status === 403) return denied('principal_forbidden', 403);
        if (response.status !== 200) return denied('identity_unavailable', 502);
        principal = await response.json();
    } catch {
        return denied('identity_unavailable', 502);
    }

    if (
        !exactFields(principal, ['schema', 'tenant_id', 'sub', 'role', 'exp', 'scopes']) ||
        principal.schema !== 'principal.v1' ||
        !identifier(principal.tenant_id) ||
        !identifier(principal.sub) ||
        !identifier(principal.role) ||
        typeof principal.exp !== 'number' ||
        !Number.isSafeInteger(principal.exp) ||
        !Array.isArray(principal.scopes) ||
        !principal.scopes.every(identifier)
    )
        return denied('invalid_principal', 502);
    if (principal.exp * 1000 <= Date.now()) return denied('session_expired', 401);
    if ((principal.role !== 'viewer' && principal.role !== 'operator') || !principal.scopes.includes('tasks:read')) {
        return denied('principal_forbidden', 403);
    }

    let ids: string[];
    try {
        ids = await readWorkspaceIds(principal.tenant_id, principal.sub, principal.role);
    } catch {
        return denied('workspace_policy_unavailable', 503);
    }
    if (principal.exp * 1000 <= Date.now()) return denied('session_expired', 401);
    if (ids.length === 0) return denied('workspace_grant_required', 403);
    log('organization workspaces: discovery authorized');
    return Response.json(
        { schema: 'workspaces.v1', organization_id: principal.tenant_id, workspace_ids: ids },
        {
            headers: { 'Cache-Control': 'no-store' },
        }
    );
}
