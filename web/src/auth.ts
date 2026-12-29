import { useCallback, useEffect, useState } from 'react';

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

    const refresh = useCallback(async () => {
        try {
            const res = await fetch('/api/auth/session');
            const data = (await res.json()) as Partial<AuthState>;
            setState({
                loading: false,
                authenticated: Boolean(data.authenticated),
                configured: Boolean(data.configured),
                identity: (data.identity as AuthState['identity']) ?? null,
            });
        } catch {
            setState({ ...INITIAL, loading: false });
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const login = useCallback(
        async (username: string, password: string): Promise<{ ok: boolean; error?: string }> => {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password }),
            });
            if (!res.ok) {
                const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
                return { ok: false, error: String(data.detail ?? data.error ?? `login failed (${res.status})`) };
            }
            await refresh();
            return { ok: true };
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
        await fetch('/api/auth/logout', { method: 'POST' });
        await refresh();
    }, [refresh]);

    return { ...state, login, register, logout, refresh };
}
