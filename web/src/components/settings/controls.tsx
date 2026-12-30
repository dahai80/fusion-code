import { Search } from 'lucide-react';
import type { ReactNode } from 'react';
import { useT } from '../../i18n';

// Spec §15/§18 settings controls: every item is a SettingsRow (left two-line
// description, right control), plain toggles save immediately, and the
// saving/error state binds to the current row while other rows stay usable.

export function SettingsRow({
    label,
    description,
    control,
    disabled,
    saving,
    error,
}: {
    label: string;
    description?: string;
    control: ReactNode;
    disabled?: boolean;
    saving?: boolean;
    error?: string;
}) {
    const t = useT();
    return (
        <div
            className={`flex items-center justify-between gap-6 border-b border-border py-3.5 last:border-b-0 ${
                disabled ? 'opacity-45' : ''
            }`}
        >
            <div className="min-w-0">
                <div className="text-[13px] font-medium text-text-primary">{label}</div>
                {description && <div className="mt-0.5 text-[13px] leading-snug text-text-muted">{description}</div>}
                {saving && <div className="mt-1 text-[11px] text-text-muted">{t('保存中…', 'Saving…')}</div>}
                {error && <div className="mt-1 text-[11px] text-error">{error}</div>}
            </div>
            <div className="flex shrink-0 items-center">{control}</div>
        </div>
    );
}

// §15: ~33×20 track, indicator sits right when on, disabled = desaturated.
export function Toggle({
    checked,
    onChange,
    disabled,
    label,
}: {
    checked: boolean;
    onChange: (next: boolean) => void;
    disabled?: boolean;
    label: string;
}) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            onClick={() => onChange(!checked)}
            className={`flex h-5 w-[33px] items-center rounded-full p-0.5 transition-colors ${
                checked ? 'bg-brand' : 'bg-bg-muted'
            } disabled:cursor-not-allowed disabled:opacity-50`}
        >
            <span
                className={`h-4 w-4 rounded-full bg-bg-elevated shadow-sm transition-transform ${
                    checked ? 'translate-x-[13px]' : 'translate-x-0'
                }`}
            />
        </button>
    );
}

export function Select({
    value,
    options,
    onChange,
    disabled,
    label,
}: {
    value: string;
    options: { value: string; label: string }[];
    onChange: (next: string) => void;
    disabled?: boolean;
    label: string;
}) {
    return (
        <select
            aria-label={label}
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            className="h-8 rounded-lg border border-border bg-bg px-2.5 text-[13px] text-text-primary outline-none transition-colors focus:border-brand disabled:opacity-50"
        >
            {options.map((opt) => (
                <option key={opt.value} value={opt.value}>
                    {opt.label}
                </option>
            ))}
        </select>
    );
}

export function Segmented({
    value,
    options,
    onChange,
    label,
}: {
    value: string;
    options: { value: string; label: string }[];
    onChange: (next: string) => void;
    label: string;
}) {
    return (
        <div
            role="radiogroup"
            aria-label={label}
            className="inline-flex items-center gap-0.5 rounded-lg bg-bg-muted p-0.5"
        >
            {options.map((opt) => (
                <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={opt.value === value}
                    onClick={() => onChange(opt.value)}
                    className={`rounded-[6px] px-3 py-1 text-xs transition-colors ${
                        opt.value === value
                            ? 'bg-bg-elevated text-text-primary shadow-sm'
                            : 'text-text-secondary hover:text-text-primary'
                    }`}
                >
                    {opt.label}
                </button>
            ))}
        </div>
    );
}

export function SearchField({
    value,
    onChange,
    placeholder,
}: {
    value: string;
    onChange: (next: string) => void;
    placeholder: string;
}) {
    const t = useT();
    return (
        <div className="flex h-[30px] items-center gap-2 rounded-lg border border-border bg-bg px-2.5">
            <Search size={13} className="shrink-0 text-text-muted" />
            <input
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder={placeholder}
                aria-label={t('搜索设置', 'Search settings')}
                className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-text-muted/70"
            />
        </div>
    );
}
