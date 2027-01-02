// Optional identity auth for the workbench (desktop login/register, Q2).
// Guest mode stays fully usable — auth is opt-in, never enforced. The server
// proxies /api/auth/* to fusion-identity (:11470) so the browser never talks
// to identity directly and no CORS surface exists. The access token lives in
// an HttpOnly cookie; /api/auth/session verifies it server-side via the
// identity verify endpoint (service-token gated).
import { log, logWarn } from './config';
import { handleOrganizationDiscovery } from './organizationWorkspaces';

const AUTH_COOKIE = 'fusion_identity_at';

function identityUrl(): string {
    return process.env.FUSION_IDENTITY_URL || 'http://127.0.0.1:11470';
}

function serviceToken(): string {
    return process.env.FUSION_IDENTITY_SERVICE_TOKEN || '';
}

export function authConfigured(): boolean {
    return Boolean(serviceToken());
}

function readCookie(req: Request, name: string): string | null {
    const header = req.headers.get('cookie') || '';
    for (const part of header.split(';')) {
        const [k, ...rest] = part.trim().split('=');
        if (k === name) return rest.join('=');
    }
    return null;
}

function json(data: unknown, status = 200, headers?: Headers): Response {
    const h = new Headers(headers);
    h.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(data), { status, headers: h });
}

async function verifyWithIdentity(token: string): Promise<Record<string, unknown> | null> {
    try {
        // /auth/verify (service-token gated) validates ACCESS tokens and
        // returns tid/role/scopes. /auth/session/verify is unusable here — it
        // only accepts type=session tokens, which login never issues.
        const res = await fetch(`${identityUrl()}/api/v1/auth/verify`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${serviceToken()}`,
            },
            body: JSON.stringify({ token }),
        });
        if (!res.ok) {
            logWarn(`auth: identity verify rejected token (${res.status})`);
            return null;
        }
        const data = (await res.json()) as Record<string, unknown>;
        // Expose only what the sidebar chip needs — no quota/scopes leak.
        return { tid: data.tid, role: data.role, tenant_status: data.tenant_status };
    } catch (err) {
        logWarn(`auth: identity verify unreachable: ${err instanceof Error ? err.message : String(err)}`);
        return null;
    }
}

async function proxyToIdentity(req: Request, subPath: string, method: string): Promise<Response> {
    const headers = new Headers(req.headers);
    headers.delete('cookie');
    headers.delete('host');
    headers.delete('connection');
    const body = method === 'GET' || method === 'HEAD' ? undefined : await req.text();
    if (body !== undefined) headers.set('Content-Length', String(new TextEncoder().encode(body).length));
    let res: Response;
    try {
        res = await fetch(`${identityUrl()}/api/v1/auth${subPath}`, { method, headers, body });
    } catch (err) {
        if (subPath === '/login') {
            logWarn('auth: identity login unreachable');
            return json({ error: 'identity_unreachable' }, 502, new Headers({ 'Cache-Control': 'no-store' }));
        }
        logWarn(`auth: identity unreachable at ${identityUrl()}: ${err instanceof Error ? err.message : String(err)}`);
        return json({ error: 'identity_unreachable' }, 502);
    }
    if (subPath === '/login' && res.ok) {
        const data = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
        const access = data?.access_token;
        const expiry = data?.expires_in;
        const maxAge = expiry === undefined ? 3600 : typeof expiry === 'number' ? Math.floor(expiry) : 0;
        const replyHeaders = new Headers({ 'Cache-Control': 'no-store' });
        if (
            typeof access !== 'string' ||
            !/^[-A-Za-z0-9._~+/]+=*$/.test(access) ||
            !Number.isSafeInteger(maxAge) ||
            maxAge <= 0
        ) {
            logWarn('auth: invalid identity login response');
            return json({ error: 'invalid_identity_login' }, 502, replyHeaders);
        }
        replyHeaders.set('Set-Cookie', `${AUTH_COOKIE}=${access}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
        log('auth: login ok, session cookie set');
        // The web client only treats a literal 200 as login success; never
        // forward other 2xx statuses from Identity.
        return json({ ok: true }, 200, replyHeaders);
    }
    if (subPath === '/logout') {
        res.headers.append('Set-Cookie', `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    }
    return new Response(res.body, res);
}

// Returns a Response for auth and organization discovery, or null to fall through.
export async function handleAuthRequest(req: Request, pathname: string): Promise<Response | null> {
    if (pathname === '/api/organization/workspaces') {
        return handleOrganizationDiscovery(req, AUTH_COOKIE, identityUrl(), 'workspaces');
    }
    if (pathname === '/api/organization/repositories') {
        return handleOrganizationDiscovery(req, AUTH_COOKIE, identityUrl(), 'repositories');
    }
    if (!pathname.startsWith('/api/auth/')) return null;
    const method = req.method;

    if (pathname === '/api/auth/session' && method === 'GET') {
        const token = readCookie(req, AUTH_COOKIE);
        if (!token) return json({ authenticated: false, configured: authConfigured() });
        const claims = await verifyWithIdentity(token);
        if (!claims) return json({ authenticated: false, configured: authConfigured() });
        return json({ authenticated: true, configured: authConfigured(), identity: claims });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
        const res = json({ ok: true });
        res.headers.append('Set-Cookie', `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        return res;
    }

    const sub = pathname.slice('/api/auth'.length);
    const allowed = new Set(['/login', '/register', '/refresh', '/logout']);
    if (!allowed.has(sub)) return json({ error: 'not_found' }, 404);
    if (sub === '/register' && method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return proxyToIdentity(req, sub, method);
}
