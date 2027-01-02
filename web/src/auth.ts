import { useCallback, useEffect, useRef, useState } from 'react';
import { isIdentifier } from './workspace';

export type TenantChoice = { tenant_id: string; display_name: string };
type LoginResult = { ok: true } | { ok: false; tenants?: TenantChoice[] };

export async function requestLogin(
    username: string,
    password: string,
    tenant_id?: string,
    request: (url: string, options: RequestInit) => Promise<Response> = fetch
): Promise<LoginResult> {
    try {
        const res = await request('/api/auth/login', {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password, tenant_id }),
        });
        if (res.status === 200) {
            const acknowledgment: unknown = await res.json().catch(() => null);
            if (
                acknowledgment !== null &&
                typeof acknowledgment === 'object' &&
                !Array.isArray(acknowledgment) &&
                Object.keys(acknowledgment).length === 1 &&
                Object.hasOwn(acknowledgment, 'ok') &&
                (acknowledgment as { ok: unknown }).ok === true
            )
                return { ok: true };
            console.warn('Sign-in acknowledgment invalid');
            return { ok: false };
        }
        if (res.status === 409) {
            const detail = (await res.json())?.detail;
            const choices = detail?.tenants;
            if (detail?.error === 'tenant_ambiguous' && Array.isArray(choices) && choices.length > 1) {
                const tenants: TenantChoice[] = [];
                const seen = new Set<string>();
                for (const choice of choices) {
                    if (
                        !isIdentifier(choice?.tenant_id) ||
                        typeof choice.display_name !== 'string' ||
                        !choice.display_name.trim() ||
                        seen.has(choice.tenant_id)
                    )
                        return { ok: false };
                    seen.add(choice.tenant_id);
                    tenants.push({ tenant_id: choice.tenant_id, display_name: choice.display_name });
                }
                return { ok: false, tenants };
            }
        }
        console.info(`Sign-in rejected (${res.status})`);
    } catch {
        console.warn('Sign-in request unavailable');
    }
    return { ok: false };
}

// Optional identity auth (guest-first: the workbench stays fully usable
// without logging in — login is opt-in and unlocks identity-backed features).
export type AuthState = {
    loading: boolean;
    authenticated: boolean;
    configured: boolean;
    identity: {
        sub?: string;
        tid?: string;
        tenant?: string;
        role?: string;
    } | null;
};

const INITIAL: AuthState = { loading: true, authenticated: false, configured: false, identity: null };

export function useAuth() {
    const [state, setState] = useState<AuthState>(INITIAL);
    const revision = useRef(0);

    const refresh = useCallback(async () => {
        const current = ++revision.current;
        try {
            const res = await fetch('/api/auth/session', { cache: 'no-store' });
            const data = (await res.json()) as Partial<AuthState>;
            if (current !== revision.current) return;
            setState({
                loading: false,
                authenticated: Boolean(data.authenticated),
                configured: Boolean(data.configured),
                identity: (data.identity as AuthState['identity']) ?? null,
            });
        } catch {
            if (current === revision.current) setState({ ...INITIAL, loading: false });
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const login = useCallback(
        async (username: string, password: string, tenantId?: string): Promise<LoginResult> => {
            const result = await requestLogin(username, password, tenantId);
            if (result.ok) void refresh();
            return result;
        },
        [refresh]
    );

    const register = useCallback(
        async (username: string, password: string, email: string): Promise<{ ok: boolean; error?: string }> => {
            const res = await fetch('/api/auth/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password, email }),
            });
            if (!res.ok) {
                const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
                return { ok: false, error: String(data.detail ?? data.error ?? `register failed (${res.status})`) };
            }
            return { ok: true };
        },
        []
    );

    const logout = useCallback(async () => {
        try {
            const response = await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
            if (!response.ok) throw new Error('logout_failed');
            revision.current++;
            setState((previous) => ({ ...previous, loading: false, authenticated: false, identity: null }));
            return true;
        } catch {
            console.warn('Sign-out request failed');
            return false;
        }
    }, []);

    return { ...state, login, register, logout, refresh };
}
