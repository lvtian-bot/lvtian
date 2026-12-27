import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Workspace } from '../bridge';
import Icon from '../MaterialIcons';

export type Connected = { workspace: Workspace };

export function useActive() {
    const active = useRef(true);
    useEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    return active;
}

/** 每个页面独立挂载；后发刷新优先，保留上一次成功的展示值。 */
export function useRead<T>(read: () => Promise<T>) {
    const latest = useRef(read);
    latest.current = read;
    const generation = useRef({ revision: 0 }).current;
    const [value, setValue] = useState<T>();
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState<{ code?: string; status?: number }>();
    const refresh = useCallback(async (override?: () => Promise<T>, invalidate = false) => {
        const revision = ++generation.revision;
        if (invalidate) setValue(undefined);
        setBusy(true);
        try {
            const next = await (override ?? latest.current)();
            if (revision !== generation.revision) return;
            setValue(next);
            setError(undefined);
            return next;
        } catch (err) {
            if (revision === generation.revision) setError((err ?? {}) as { code?: string; status?: number });
        } finally {
            if (revision === generation.revision) setBusy(false);
        }
    }, [generation]);
    useEffect(() => {
        refresh();
        return () => { generation.revision++; };
    }, [refresh, generation]);
    return { value, busy, error, refresh };
}

export function Bar({ title, back, refresh, busy }: {
    title?: string; back?: () => void; refresh: () => void; busy: boolean;
}) {
    const { t } = useTranslation();
    return <div className="ag-bar">
        {back && <button type="button" onClick={back} aria-label={t('common.back')}><Icon name="arrow-back" size={18}/></button>}
        <strong>{title}</strong>
        <button type="button" disabled={busy} onClick={() => refresh()}>
            <Icon name="refresh" size={16}/>{t(busy ? 'common.loading' : 'automaticTasks.refresh')}
        </button>
    </div>;
}

export function Failure({ retry, message = 'pageRefresh.syncFailed' }: { retry: () => void; message?: string }) {
    const { t } = useTranslation();
    return <div role="alert">{t(message)} <button onClick={() => retry()}>{t('common.retry')}</button></div>;
}
