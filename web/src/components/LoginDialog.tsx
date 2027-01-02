import { FormField, SelectInput, SubmitButton } from '@fusion/web-ui';
import { Mail, ShieldCheck, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { TenantChoice, requestLogin } from '../auth';
import { useT } from '../i18n';

type Mode = 'login' | 'register';

interface LoginDialogProps {
    onClose: () => void;
    login: (username: string, password: string, tenantId?: string) => ReturnType<typeof requestLogin>;
    allowRegistration?: boolean;
    register: (username: string, password: string, email: string) => Promise<{ ok: boolean; error?: string }>;
}

// Guest-first auth dialog: login/register against fusion-identity via the
// server proxy. Failure to reach identity never blocks the workbench —
// the dialog just reports the error and the user can close it.
export function LoginDialog({ onClose, login, register, allowRegistration = true }: LoginDialogProps) {
    const t = useT();
    const [mode, setMode] = useState<Mode>('login');
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [email, setEmail] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [registered, setRegistered] = useState(false);

    const [tenants, setTenants] = useState<TenantChoice[]>([]);
    const [tenant, setTenant] = useState('');
    const dialogRef = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        // StrictMode double-invokes effects in dev; showModal on an already
        // open dialog throws InvalidStateError and crashes the app.
        if (!dialogRef.current?.open) dialogRef.current?.showModal();
    }, []);
    useEffect(() => {
        if (tenants.length) dialogRef.current?.querySelector('select')?.focus();
    }, [tenants]);

    const emailOk = mode === 'login' || /.+@.+\..+/.test(email.trim());
    const invalid = !username.trim() || !password || !emailOk || (tenants.length > 0 && !tenant);

    const submit = async () => {
        if (busy || invalid) return;
        setBusy(true);
        setError(null);
        try {
            if (mode === 'register') {
                const result = await register(username.trim(), password, email.trim());
                if (result.ok) {
                    setRegistered(true);
                    setMode('login');
                    setPassword('');
                    return;
                }
            } else {
                const result = await login(username.trim(), password, tenant || undefined);
                if (result.ok) {
                    onClose();
                    return;
                }
                if (result.tenants) {
                    setTenant('');
                    setTenants(result.tenants);
                    return;
                }
            }
            setError(t('请求失败。请检查登录信息后重试。', 'Request failed. Check your details and try again.'));
        } catch {
            console.warn('Account request unavailable');
            setError(t('账号服务暂不可用，请重试。', 'Account service unavailable. Try again.'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <dialog
            ref={dialogRef}
            aria-labelledby="auth-title"
            className="m-auto w-full max-w-sm rounded-2xl border border-border bg-bg-elevated p-6 text-text-primary shadow-overlay backdrop:bg-black/50"
            onCancel={(event) => {
                event.preventDefault();
                if (!busy) onClose();
            }}
        >
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <div className="flex items-center justify-between">
                    <h2 id="auth-title" className="flex items-center gap-2 text-base font-semibold">
                        <ShieldCheck size={17} className="text-brand" />
                        {mode === 'login'
                            ? t('登录 Fusion 账号', 'Sign in to Fusion')
                            : t('注册账号', 'Create account')}
                    </h2>
                    <button
                        type="button"
                        onClick={() => !busy && onClose()}
                        className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                        aria-label={t('关闭', 'Close')}
                    >
                        <X size={15} />
                    </button>
                </div>

                {registered ? (
                    <p className="mt-4 rounded-lg border border-border bg-bg px-3 py-2 text-sm text-text-secondary">
                        {t(
                            '注册成功。请查收验证邮件，完成验证后登录。',
                            'Registered. Check your inbox, verify your email, then sign in.'
                        )}
                    </p>
                ) : null}

                <fieldset disabled={busy} className="mt-4 space-y-3">
                    <div>
                        <label className="mb-1 block text-xs font-medium text-text-muted" htmlFor="auth-username">
                            {t('用户名', 'Username')}
                        </label>
                        <input
                            id="auth-username"
                            value={username}
                            onChange={(e) => {
                                setUsername(e.target.value);
                                setTenants([]);
                                setTenant('');
                            }}
                            autoComplete="username"
                            className="h-9 w-full rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-brand"
                            placeholder="3–64 位字母/数字/._-"
                        />
                    </div>
                    {mode === 'register' ? (
                        <div>
                            <label className="mb-1 block text-xs font-medium text-text-muted" htmlFor="auth-email">
                                {t('邮箱', 'Email')}
                            </label>
                            <input
                                id="auth-email"
                                type="email"
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                autoComplete="email"
                                className="h-9 w-full rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-brand"
                                placeholder={t('用于验证邮件', 'For the verification email')}
                            />
                        </div>
                    ) : null}
                    <div>
                        <label className="mb-1 block text-xs font-medium text-text-muted" htmlFor="auth-password">
                            {t('密码', 'Password')}
                        </label>
                        <input
                            id="auth-password"
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') void submit();
                            }}
                            className="h-9 w-full rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-brand"
                            placeholder={mode === 'register' ? t('至少 10 位', 'At least 10 characters') : ''}
                        />
                    </div>
                    {tenants.length > 0 && (
                        <FormField htmlFor="auth-organization" label={t('选择登录组织', 'Choose an organization')}>
                            <SelectInput
                                id="auth-organization"
                                value={tenant}
                                onChange={(id) =>
                                    setTenant(tenants.some((option) => option.tenant_id === id) ? id : '')
                                }
                                options={[
                                    { value: '', label: t('请选择组织', 'Select an organization') },
                                    ...tenants.map((option) => ({
                                        value: option.tenant_id,
                                        label: `${option.display_name} (${option.tenant_id})`,
                                    })),
                                ]}
                            />
                        </FormField>
                    )}
                </fieldset>

                {error ? (
                    <p
                        role="alert"
                        className="mt-3 rounded-lg border border-error/25 bg-error/10 px-3 py-2 text-xs text-error"
                    >
                        {error}
                    </p>
                ) : null}

                <div className="mt-4">
                    <SubmitButton
                        onAction={submit}
                        disabled={busy || invalid}
                        busyLabel={t('处理中…', 'Working…')}
                        label={mode === 'login' ? t('登录', 'Sign in') : t('注册', 'Register')}
                    />
                </div>

                {allowRegistration && (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                            setTenants([]);
                            setTenant('');
                            setMode(mode === 'login' ? 'register' : 'login');
                            setError(null);
                            setRegistered(false);
                            if (mode === 'login') setEmail('');
                        }}
                        className="mt-3 flex w-full items-center justify-center gap-1 text-xs text-text-muted transition-colors hover:text-brand"
                    >
                        <Mail size={12} />
                        {mode === 'login'
                            ? t('没有账号？注册一个', 'No account? Create one')
                            : t('已有账号？去登录', 'Have an account? Sign in')}
                    </button>
                )}
            </form>
        </dialog>
    );
}
