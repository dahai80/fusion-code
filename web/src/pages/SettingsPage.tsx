import { ArrowLeft, Bell, ChevronRight, Info, Palette, Save, ShieldCheck, SlidersHorizontal, User } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { PermissionMode, SessionPermissions } from '../../shared/types';
import { API_BASE, api } from '../api';
import { Segmented, Select, SettingsRow, Toggle } from '../components/settings/controls';
import { navigate } from '../App';
import { useT } from '../i18n';
import { isEmbedded, setTheme } from '../theme';

// §14 settings shell: left directory (search + sections, 224×30 selected row)
// + right content column. §18 controls only carry REAL data: language
// (current session lang), theme (standalone switch), permission defaults
// (existing API). Entries without a backend render disabled "coming soon" —
// never faked.
type SectionId = 'general' | 'appearance' | 'notifications' | 'permissions' | 'account';

const SECTIONS: { id: SectionId; zh: string; en: string; group: string }[] = [
    { id: 'account', zh: '账户', en: 'Account', group: 'account' },
    { id: 'general', zh: '常规', en: 'General', group: 'app' },
    { id: 'appearance', zh: '外观', en: 'Appearance', group: 'app' },
    { id: 'notifications', zh: '通知', en: 'Notifications', group: 'app' },
    { id: 'permissions', zh: '权限', en: 'Permissions', group: 'coding' },
];

const TOOL_DOCS: { name: string; zh: string; en: string; write: boolean }[] = [
    { name: 'Read', zh: '读取文件', en: 'Read files', write: false },
    { name: 'Glob', zh: '文件名匹配', en: 'Filename globbing', write: false },
    { name: 'Grep', zh: '内容搜索', en: 'Content search', write: false },
    { name: 'Edit', zh: '编辑文件', en: 'Edit files', write: true },
    { name: 'Write', zh: '写入文件', en: 'Write files', write: true },
    { name: 'Bash', zh: '执行命令', en: 'Run commands', write: true },
];

// setNav2.jpg: every directory row carries an icon.
const SECTION_ICONS: Record<SectionId, ReactNode> = {
    account: <User size={14} className="shrink-0 text-text-muted" />,
    general: <SlidersHorizontal size={14} className="shrink-0 text-text-muted" />,
    appearance: <Palette size={14} className="shrink-0 text-text-muted" />,
    notifications: <Bell size={14} className="shrink-0 text-text-muted" />,
    permissions: <ShieldCheck size={14} className="shrink-0 text-text-muted" />,
};

const COMING_SOON_ROWS = {
    general: [
        { zh: '项目外聊天文件夹', en: 'Chat folder outside projects' },
        { zh: '默认文件打开位置', en: 'Default file open location' },
        { zh: '启动界面', en: 'Launch surface' },
        { zh: '运行时防止系统休眠', en: 'Prevent system sleep while running' },
    ],
    notifications: [
        { zh: '轮次完成通知', en: 'Turn-complete notifications' },
        { zh: '权限通知', en: 'Permission notifications' },
        { zh: '通知提示音', en: 'Notification sound' },
    ],
} as const;

export function SettingsPage() {
    const t = useT();
    const [section, setSection] = useState<SectionId>('general');
    const [query, setQuery] = useState('');
    const [version, setVersion] = useState('');
    // Global default permissions applied to NEW sessions; existing sessions
    // keep their own rules.
    const [defaults, setDefaults] = useState<SessionPermissions | null>(null);
    const [saved, setSaved] = useState(false);
    const [saveError, setSaveError] = useState(false);
    const themeEditable = !isEmbedded();
    const [themeMode, setThemeMode] = useState<'dark' | 'light'>(() =>
        typeof document !== 'undefined' && document.documentElement.classList.contains('light') ? 'light' : 'dark'
    );

    useEffect(() => {
        void fetch(`${API_BASE}/health`)
            .then((res) => res.json())
            .then((body: { version?: string }) => setVersion(body.version ?? ''))
            .catch(() => setVersion(''));
        void api
            .getDefaultPermissions()
            .then(({ permissions }) => setDefaults(permissions))
            .catch(() => setDefaults(null));
    }, []);

    const toggleDefaultTool = (tool: string) => {
        if (!defaults) return;
        const has = defaults.allowedTools.includes(tool);
        const tools = has ? defaults.allowedTools.filter((x) => x !== tool) : [...defaults.allowedTools, tool];
        setDefaults({ ...defaults, allowedTools: tools });
        setSaved(false);
    };

    const saveDefaults = async () => {
        if (!defaults) return;
        setSaveError(false);
        try {
            const { permissions } = await api.setDefaultPermissions(defaults.mode, defaults.allowedTools);
            setDefaults(permissions);
            setSaved(true);
        } catch {
            setSaved(false);
            setSaveError(true);
        }
    };

    const navRows = useMemo(() => {
        const q = query.trim().toLowerCase();
        return SECTIONS.filter((s) => !q || t(s.zh, s.en).toLowerCase().includes(q));
    }, [query, t]);

    const grouped: { group: string; rows: typeof SECTIONS }[] = [
        { group: t('账户', 'Account'), rows: navRows.filter((s) => s.group === 'account') },
        { group: t('应用', 'App'), rows: navRows.filter((s) => s.group === 'app') },
        { group: t('编码', 'Coding'), rows: navRows.filter((s) => s.group === 'coding') },
    ].filter((g) => g.rows.length > 0);

    const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[1];

    return (
        <div className="mx-auto flex w-full max-w-5xl gap-6 p-6">
            {/* §14 left directory: back link + persistent search above the list */}
            <nav className="w-[224px] shrink-0 space-y-4">
                <button
                    type="button"
                    onClick={() => navigate('#/sessions')}
                    className="flex h-[30px] items-center gap-2 rounded-lg px-2 text-[13px] text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                >
                    <ArrowLeft size={14} />
                    {t('返回应用', 'Back to app')}
                </button>
                <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('搜索设置', 'Search settings')}
                    aria-label={t('搜索设置', 'Search settings')}
                    className="h-[30px] w-full rounded-lg border border-border bg-bg px-2.5 text-[13px] outline-none placeholder:text-text-muted/70 focus:border-brand"
                />
                {grouped.map((group) => (
                    <div key={group.group}>
                        <div className="px-2 pb-1 text-xs text-text-muted">{group.group}</div>
                        {group.rows.map((s) => (
                            <button
                                key={s.id}
                                type="button"
                                onClick={() => setSection(s.id)}
                                aria-current={s.id === section}
                                className={`flex h-[30px] w-full items-center justify-between rounded-lg px-2 text-left text-[13px] transition-colors ${
                                    s.id === section
                                        ? 'bg-bg-muted text-text-primary'
                                        : 'text-text-secondary hover:bg-bg-muted/60'
                                }`}
                            >
                                <span className="flex min-w-0 items-center gap-2">
                                    {SECTION_ICONS[s.id]}
                                    <span className="truncate">{t(s.zh, s.en)}</span>
                                </span>
                                <ChevronRight size={13} className="text-text-muted" />
                            </button>
                        ))}
                    </div>
                ))}
            </nav>

            {/* §14 right content column */}
            <div className="min-w-0 flex-1">
                <h1 className="text-2xl font-semibold tracking-tight">{t(current.zh, current.en)}</h1>
                <p className="mt-1 text-sm text-text-muted">
                    {t('fusion-code 会话与权限偏好。', 'fusion-code session and permission preferences.')}
                </p>

                <div className="mt-5">
                    {section === 'general' && (
                        <div className="rounded-[10px] border border-border bg-bg-elevated px-4 shadow-sm shadow-zinc-900/5">
                            <SettingsRow
                                label={t('界面语言', 'Interface language')}
                                description={t(
                                    '语言由桌面宿主切换；独立网页模式跟随浏览器。',
                                    'Language follows the desktop host; standalone web follows the browser.'
                                )}
                                control={
                                    <Select
                                        label={t('界面语言', 'Interface language')}
                                        value={
                                            typeof document !== 'undefined' && document.documentElement.lang === 'en'
                                                ? 'en'
                                                : 'zh'
                                        }
                                        options={[
                                            { value: 'zh', label: '中文' },
                                            { value: 'en', label: 'English' },
                                        ]}
                                        onChange={() => undefined}
                                        disabled
                                    />
                                }
                            />
                            {COMING_SOON_ROWS.general.map((row) => (
                                <SettingsRow
                                    key={row.en}
                                    label={t(row.zh, row.en)}
                                    control={
                                        <Toggle
                                            checked={false}
                                            onChange={() => undefined}
                                            disabled
                                            label={t('即将支持', 'Coming soon')}
                                        />
                                    }
                                />
                            ))}
                        </div>
                    )}

                    {section === 'appearance' && (
                        <div className="rounded-[10px] border border-border bg-bg-elevated px-4 shadow-sm shadow-zinc-900/5">
                            <SettingsRow
                                label={t('主题', 'Theme')}
                                description={
                                    themeEditable
                                        ? t('独立网页模式下即时生效。', 'Applies immediately in standalone web mode.')
                                        : t('由桌面宿主控制。', 'Controlled by the desktop host.')
                                }
                                control={
                                    <Segmented
                                        label={t('主题', 'Theme')}
                                        value={themeMode}
                                        options={[
                                            { value: 'dark', label: t('深色', 'Dark') },
                                            { value: 'light', label: t('浅色', 'Light') },
                                        ]}
                                        onChange={(next) => {
                                            if (!themeEditable) return;
                                            const mode = next === 'light' ? 'light' : 'dark';
                                            setThemeMode(mode);
                                            setTheme(mode);
                                        }}
                                    />
                                }
                            />
                        </div>
                    )}

                    {section === 'notifications' && (
                        <div className="rounded-[10px] border border-border bg-bg-elevated px-4 shadow-sm shadow-zinc-900/5">
                            {COMING_SOON_ROWS.notifications.map((row) => (
                                <SettingsRow
                                    key={row.en}
                                    label={t(row.zh, row.en)}
                                    control={
                                        <Toggle
                                            checked={false}
                                            onChange={() => undefined}
                                            disabled
                                            label={t('即将支持', 'Coming soon')}
                                        />
                                    }
                                />
                            ))}
                        </div>
                    )}

                    {section === 'permissions' && (
                        <div className="space-y-4">
                            <div className="rounded-[10px] border border-border bg-bg-elevated shadow-sm shadow-zinc-900/5">
                                <div className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm font-medium">
                                    <ShieldCheck size={15} className="text-brand" />
                                    {t('新会话默认权限', 'New-session defaults')}
                                </div>
                                {defaults ? (
                                    <div className="px-4 py-2">
                                        <SettingsRow
                                            label={t('权限模式', 'Permission mode')}
                                            description={t(
                                                '允许列表仅放行勾选工具；每次确认则写操作默认拒绝。',
                                                'Allowlist permits only checked tools; ask-every-time denies writes by default.'
                                            )}
                                            saving={false}
                                            error={
                                                saveError ? t('保存失败，请重试', 'Save failed, try again') : undefined
                                            }
                                            control={
                                                <Segmented
                                                    label={t('权限模式', 'Permission mode')}
                                                    value={defaults.mode}
                                                    options={[
                                                        { value: 'allowlist', label: t('允许列表', 'Allowlist') },
                                                        { value: 'ask', label: t('每次确认', 'Ask every time') },
                                                    ]}
                                                    onChange={(next) => {
                                                        setDefaults({ ...defaults, mode: next as PermissionMode });
                                                        setSaved(false);
                                                    }}
                                                />
                                            }
                                        />
                                        <div className="divide-y divide-border rounded-[10px] border border-border bg-bg">
                                            {TOOL_DOCS.map((tool) => (
                                                <div key={tool.name} className="flex items-center justify-between px-3">
                                                    <span className="flex items-center gap-3 py-2 text-xs">
                                                        <span className="font-mono text-text-primary">{tool.name}</span>
                                                        <span className="text-text-muted">{t(tool.zh, tool.en)}</span>
                                                        <span
                                                            className={`rounded-md px-1.5 py-0.5 ${
                                                                tool.write
                                                                    ? 'bg-warning/15 text-warning'
                                                                    : 'bg-success/15 text-success'
                                                            }`}
                                                        >
                                                            {tool.write ? t('写', 'write') : t('读', 'read')}
                                                        </span>
                                                    </span>
                                                    <Toggle
                                                        checked={defaults.allowedTools.includes(tool.name)}
                                                        onChange={() => toggleDefaultTool(tool.name)}
                                                        label={tool.name}
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                        <div className="flex items-center gap-2 py-3">
                                            <button
                                                type="button"
                                                onClick={() => void saveDefaults()}
                                                className="flex items-center gap-1.5 rounded-md bg-brand/10 px-3 py-1.5 text-xs font-medium text-brand transition-colors hover:bg-brand/20"
                                            >
                                                <Save size={12} />
                                                {t('保存默认权限', 'Save defaults')}
                                            </button>
                                            {saved && (
                                                <span className="text-xs text-success">{t('已保存', 'Saved')}</span>
                                            )}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="px-4 py-3 text-xs text-text-muted">{t('加载中…', 'Loading…')}</div>
                                )}
                            </div>
                            <div className="rounded-[10px] border border-border bg-bg-elevated shadow-sm shadow-zinc-900/5">
                                <div className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm font-medium">
                                    <Info size={15} className="text-brand" />
                                    {t('权限语义', 'Rule semantics')}
                                </div>
                                <div className="divide-y divide-border px-4 text-sm text-text-secondary">
                                    <div className="py-3">
                                        <div className="font-medium text-text-primary">
                                            {t('允许列表 (Allowlist)', 'Allowlist')}
                                        </div>
                                        <p className="mt-1 text-xs leading-relaxed">
                                            {t(
                                                '仅勾选的工具可被会话调用，其余一律拒绝。默认：Read、Glob、Grep（只读）。',
                                                'Only checked tools may be invoked; everything else is denied. Default: Read, Glob, Grep (read-only).'
                                            )}
                                        </p>
                                    </div>
                                    <div className="py-3">
                                        <div className="font-medium text-text-primary">
                                            {t('每次确认 (Ask every time)', 'Ask every time')}
                                        </div>
                                        <p className="mt-1 text-xs leading-relaxed">
                                            {t(
                                                '写操作默认拒绝，内核以错误形式在会话中提示，由你决定是否加入允许列表后重试。',
                                                'Writes are denied by default; the kernel surfaces the denial in-session and you decide whether to grant and retry.'
                                            )}
                                        </p>
                                    </div>
                                </div>
                                {version && (
                                    <div className="border-t border-border px-4 py-2 text-xs tabular-nums text-text-muted">
                                        fusion-code-web v{version}
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {section === 'account' && (
                        <div className="rounded-[10px] border border-border bg-bg-elevated px-4 shadow-sm shadow-zinc-900/5">
                            <SettingsRow
                                label={t('使用情况和计费', 'Usage and billing')}
                                description={t('查看用量统计的入口。', 'Entry point for usage statistics.')}
                                control={
                                    <a
                                        href="#/usage"
                                        className="rounded-md bg-bg-muted px-3 py-1.5 text-xs text-text-secondary transition-colors hover:text-text-primary"
                                    >
                                        {t('打开用量', 'Open usage')}
                                    </a>
                                }
                            />
                            <SettingsRow
                                label={t('资料与安全', 'Profile and security')}
                                description={t('由 fusion-identity 宿主管理。', 'Managed by the fusion-identity host.')}
                                control={
                                    <Toggle
                                        checked={false}
                                        onChange={() => undefined}
                                        disabled
                                        label={t('即将支持', 'Coming soon')}
                                    />
                                }
                            />
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
