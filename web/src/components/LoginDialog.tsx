import { KeyRound, Mail, ShieldCheck, UserPlus, X } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../i18n';

type Mode = 'login' | 'register';

interface LoginDialogProps {
    onClose: () => void;
    onLoggedIn: () => void;
    login: (username: string, password: string) => Promise<{ ok: boolean; error?: string }>;
    register: (username: string, password: string, email: string) => Promise<{ ok: boolean; error?: string }>;
}

// Guest-first auth dialog: login/register against fusion-identity via the
// server proxy. Failure to reach identity never blocks the workbench —
// the dialog just reports the error and the user can close it.
export function LoginDialog({ onClose, onLoggedIn, login, register }: LoginDialogProps) {
    const t = useT();
    const [mode, setMode] = useState<Mode>('login');
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [email, setEmail] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [registered, setRegistered] = useState(false);

    const emailOk = mode === 'login' || /.+@.+\..+/.test(email.trim());

    const submit = async () => {
        if (busy || !username.trim() || !password || !emailOk) return;
        setBusy(true);
        setError(null);
        const res =
            mode === 'login'
                ? await login(username.trim(), password)
                : await register(username.trim(), password, email.trim());
        setBusy(false);
        if (res.ok) {
            if (mode === 'register') {
                setRegistered(true);
                setMode('login');
                return;
            }
            onLoggedIn();
            onClose();
        } else {
            setError(res.error ?? t('操作失败', 'Request failed'));
        }
    };

    return (
        <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
            onClick={() => !busy && onClose()}
            onKeyDown={(e) => {
                if (e.key === 'Escape' && !busy) onClose();
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                className="w-full max-w-sm rounded-[12px] border border-border bg-bg-elevated p-5 shadow-overlay"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between">
                    <h2 className="flex items-center gap-2 text-base font-semibold">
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

                <div className="mt-4 space-y-3">
                    <div>
                        <label className="mb-1 block text-xs font-medium text-text-muted" htmlFor="auth-username">
                            {t('用户名', 'Username')}
                        </label>
                        <input
                            id="auth-username"
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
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
                </div>

                {error ? (
                    <p className="mt-3 rounded-lg border border-error/25 bg-error/10 px-3 py-2 text-xs text-error">
                        {error}
                    </p>
                ) : null}

                <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={busy || !username.trim() || !password || !emailOk}
                    className="mt-4 flex h-9 w-full items-center justify-center gap-2 rounded-md bg-brand text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                    {mode === 'login' ? <KeyRound size={14} /> : <UserPlus size={14} />}
                    {busy ? t('处理中…', 'Working…') : mode === 'login' ? t('登录', 'Sign in') : t('注册', 'Register')}
                </button>

                <button
                    type="button"
                    onClick={() => {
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
            </div>
        </div>
    );
}
