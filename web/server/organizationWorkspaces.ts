import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { log, logWarn } from './config';

// Workspace selectors and grant workspace IDs share the repository_id cap:
// 128 characters is the longest identifier any trusted input may carry.
const MAX_ID_LENGTH = 128;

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

function denied(resource: 'workspaces' | 'repositories', error: string, status: number): Response {
    logWarn(`organization ${resource}: ${error}`);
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

// Grants are operator-managed trust inputs: reject symlinks (the target can
// be swapped after approval) and world-writable files (any local user could
// rewrite them). Group-writable stays allowed so shared admin setups work.
async function readTrustedPolicy(path: string): Promise<unknown> {
    const stats = await lstat(path);
    if (stats.isSymbolicLink() || (process.platform !== 'win32' && (stats.mode & 0o002) !== 0)) {
        throw new Error('untrusted_grants_file');
    }
    return JSON.parse(await readFile(path, 'utf8'));
}

async function readWorkspaceIds(tenant: string, sub: string, role: string): Promise<string[]> {
    const path = process.env.FUSION_CODE_WORKSPACE_GRANTS_FILE;
    if (!path || !isAbsolute(path)) throw new Error('missing_workspace_policy');
    const policy: unknown = await readTrustedPolicy(path);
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
            grant.workspace_id.length > MAX_ID_LENGTH ||
            (grant.role !== 'viewer' && grant.role !== 'operator')
        )
            throw new Error('invalid_workspace_grant');
        if (grant.tenant_id === tenant && grant.sub === sub && grant.role === role) ids.add(grant.workspace_id);
    }
    return [...ids].sort();
}

async function readRepositoryIds(tenant: string, sub: string, role: string, workspaceId: string): Promise<string[]> {
    const path = process.env.FUSION_CODE_REPOSITORY_GRANTS_FILE;
    if (!path || !isAbsolute(path)) throw new Error('missing_repository_policy');
    const policy: unknown = await readTrustedPolicy(path);
    if (
        !exactFields(policy, ['schema', 'grants']) ||
        policy.schema !== 'repository-grants.v1' ||
        !Array.isArray(policy.grants)
    ) {
        throw new Error('invalid_repository_policy');
    }
    const ids = new Set<string>();
    for (const grant of policy.grants as unknown[]) {
        if (
            !exactFields(grant, ['tenant_id', 'sub', 'role', 'workspace_id', 'repository_id']) ||
            !identifier(grant.tenant_id) ||
            !identifier(grant.sub) ||
            !identifier(grant.workspace_id) ||
            (grant.role !== 'viewer' && grant.role !== 'operator') ||
            typeof grant.repository_id !== 'string' ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(grant.repository_id)
        )
            throw new Error('invalid_repository_grant');
        if (
            grant.tenant_id === tenant &&
            grant.sub === sub &&
            grant.role === role &&
            grant.workspace_id === workspaceId
        ) {
            ids.add(grant.repository_id);
        }
    }
    return [...ids].sort();
}

export async function handleOrganizationDiscovery(
    req: Request,
    cookieName: string,
    identityBase: string,
    resource: 'workspaces' | 'repositories'
): Promise<Response> {
    const deny = (error: string, status: number) => denied(resource, error, status);
    if (req.method !== 'GET') return deny('method_not_allowed', 405);
    const url = new URL(req.url);
    const workspaceId = resource === 'repositories' ? url.searchParams.get('workspace_id') : null;
    const invalidQuery =
        resource === 'repositories'
            ? !identifier(workspaceId) || workspaceId!.length > MAX_ID_LENGTH || [...url.searchParams].length !== 1
            : Boolean(url.search);
    const hasSelectorHeader = [...req.headers.keys()].some((name) => {
        if (name === 'user-agent' || gatewayIdentityHeaders.has(name)) return false;
        if (resource === 'workspaces') return selectorHeader.test(name);
        const normalized = name.replaceAll('_', '-');
        return selectorHeader.test(normalized) || /(?:^|-)(?:repositor(?:y|ies)|repos?)(?:-|$)/.test(normalized);
    });
    if (invalidQuery || hasSelectorHeader) {
        return deny('unexpected_selector', 400);
    }
    const token = sessionBearer(req, cookieName);
    if (!token) return deny('session_required', 401);

    if (Object.keys(process.env).some((key) => /^(?:https?|all)_proxy$/i.test(key) && process.env[key])) {
        return deny('identity_proxy_not_allowed', 502);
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
        if (response.status === 401) return deny('session_rejected', 401);
        if (response.status === 403) return deny('principal_forbidden', 403);
        if (response.status !== 200) return deny('identity_unavailable', 502);
        principal = await response.json();
    } catch {
        return deny('identity_unavailable', 502);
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
        return deny('invalid_principal', 502);
    if (principal.exp * 1000 <= Date.now()) return deny('session_expired', 401);
    if ((principal.role !== 'viewer' && principal.role !== 'operator') || !principal.scopes.includes('tasks:read')) {
        return deny('principal_forbidden', 403);
    }

    let ids: string[];
    try {
        ids = await readWorkspaceIds(principal.tenant_id, principal.sub, principal.role);
    } catch {
        return deny('workspace_policy_unavailable', 503);
    }
    if (principal.exp * 1000 <= Date.now()) return deny('session_expired', 401);
    if (workspaceId !== null) {
        if (!ids.includes(workspaceId)) return deny('workspace_grant_required', 403);
        let repositoryIds: string[];
        try {
            repositoryIds = await readRepositoryIds(principal.tenant_id, principal.sub, principal.role, workspaceId);
        } catch {
            return deny('repository_policy_unavailable', 503);
        }
        if (principal.exp * 1000 <= Date.now()) return deny('session_expired', 401);
        log('organization repositories: discovery authorized');
        return Response.json(
            {
                schema: 'repositories.v1',
                organization_id: principal.tenant_id,
                workspace_id: workspaceId,
                repository_ids: repositoryIds,
            },
            { headers: { 'Cache-Control': 'no-store' } }
        );
    }
    if (ids.length === 0) return deny('workspace_grant_required', 403);
    log('organization workspaces: discovery authorized');
    return Response.json(
        { schema: 'workspaces.v1', organization_id: principal.tenant_id, workspace_ids: ids },
        {
            headers: { 'Cache-Control': 'no-store' },
        }
    );
}
