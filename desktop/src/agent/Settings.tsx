import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { decodeModelSnapshot, groupModels } from '../../../src/utils/modelCatalog';
import { request } from '../client';
import { Bar, Failure, useActive, useRead, type Connected } from './common';
import { Accounts } from './Accounts';

type Mode = 'workspace-write' | 'danger-full-access';

export function Settings({ workspace }: Connected) {
    const { t } = useTranslation();
    const active = useActive();
    const [writing, write] = useState(false);
    const [notice, notify] = useState('');
    const [minutes, edit] = useState<string>();
    const permission = useRead(async () => {
        const { permissionMode } = await request<{ permissionMode: Mode }>(workspace, '/api/permission');
        if (!['workspace-write', 'danger-full-access'].includes(permissionMode)) throw new Error('invalid_permission');
        return permissionMode;
    });
    const heartbeat = useRead(async () => {
        const result = await request<{ minutes: number }>(workspace, '/api/heartbeat');
        if (!Number.isSafeInteger(result.minutes) || result.minutes < 0) throw new Error('invalid_heartbeat');
        return result.minutes;
    });
    const model = useRead(async () => {
        const value = decodeModelSnapshot(await request(workspace, '/api/model'));
        if (!value?.options) throw new Error('invalid_catalog');
        return value;
    });
    const current = model.value;
    const options = current?.options ?? [];
    const id = (item: { provider: string; model: string }) => JSON.stringify([item.provider, item.model]);
    const reasoning = current?.reasoning;
    const valueMissing = current && !options.some(item => id(item) === id(current));
    const sync = () => { permission.refresh(); heartbeat.refresh(); model.refresh(); };
    const save = async (path: string, payload: object, success: string, verify: () => Promise<boolean>) => {
        if (writing) return;
        write(true);
        notify('');
        try {
            let failure: string | undefined;
            try { await request(workspace, path, payload); }
            catch (err) {
                const error = err as { code?: string; status?: number };
                failure = error.code === 'TASK_RUNNING' ? 'assistant.remoteTaskRunning' : !error.status || error.status === 408
                    ? 'assistant.remoteUnconfirmed' : 'assistant.remoteApplyFailed';
            }
            if (!active.current) return;
            // 写请求超时并不能说明没有生效。只回读，不重复提交。
            const verified = await verify();
            if (verified && path === '/api/heartbeat') edit(undefined);
            notify(verified ? success : failure ?? 'assistant.remoteUnconfirmed');
        } finally { write(false); }
    };
    const changePermission = (permissionMode: Mode) => {
        if (permissionMode === 'danger-full-access' && !window.confirm(t('assistant.permissionDangerAlertTitle')
            + '\n' + t('assistant.permissionDangerAlertContent'))) return;
        save('/api/permission', { permissionMode }, 'assistant.remoteApplySuccess',
            async () => await permission.refresh() === permissionMode);
    };
    const changeModel = (choice: string) => {
        const selected = options.find(item => id(item) === choice);
        if (!selected) return;
        const { provider, model: name } = selected;
        save('/api/model', { provider, model: name }, 'assistant.modelApplySuccess', async () => {
            const result = await model.refresh();
            return !!result && choice === id(result);
        });
    };
    const changeReasoning = (effort: string | null) => {
        if (!current) return;
        save('/api/model/reasoning', { provider: current.provider, model: current.model, effort },
            'assistant.reasoningApplySuccess', async () => {
                const result = await model.refresh();
                return !!result && id(result) === id(current) && result.reasoning?.selected === effort;
            });
    };
    const busy = writing || model.busy || permission.busy || heartbeat.busy;
    const valid = minutes !== undefined && /^\d+$/.test(minutes) && Number.isSafeInteger(Number(minutes));
    return <>
        <Bar title={t('settings.agentExecGroup')} busy={busy} refresh={sync}/>
        <div className="ag-block">
            <label className="ag-line">{t('assistant.permissionRow')}
                <select value={permission.value ?? ''} disabled={!permission.value || writing || permission.busy || !!permission.error}
                    onChange={event => changePermission(event.target.value as Mode)}>
                    {!permission.value && <option value="">{t('assistant.modelNotLoaded')}</option>}
                    <option value="workspace-write">{t('assistant.permissionWorkspace')}</option>
                    <option value="danger-full-access">{t('assistant.permissionDanger')}</option>
                </select>
            </label>
            {permission.error && <Failure retry={permission.refresh}/>}
            <label className="ag-line">{t('assistant.modelTitle')}
                <select value={current ? id(current) : ''} onChange={event => changeModel(event.target.value)}
                    disabled={writing || model.busy || !!model.error || !options.length}>
                    {!current && <option value="">{t('assistant.modelNotLoaded')}</option>}
                    {valueMissing && <option value={id(current)}>{current.model}</option>}
                    {[...groupModels(options)].map(([provider, items]) => <optgroup key={provider} label={items[0].providerName || provider}>
                        {items.map(item => <option key={id(item)} value={id(item)}>{item.name || item.model}</option>)}
                    </optgroup>)}
                </select>
            </label>
            {reasoning && <label className="ag-line">{t('assistant.reasoningTitle')}
                <select value={reasoning.selected ?? ''} disabled={writing || model.busy || !!model.error}
                    onChange={event => changeReasoning(event.target.value || null)}>
                    <option value="">{t('assistant.reasoningDefault')}</option>
                    {reasoning.options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
            </label>}
            {(model.error || reasoning === null || !!current?.failedProviders?.length || (current && !options.length))
                && <Failure retry={model.refresh} message={current && !options.length ? 'assistant.modelEmpty' : 'assistant.modelReadFailed'}/>}
            <form className="ag-line" onSubmit={event => {
                event.preventDefault();
                if (valid) save('/api/heartbeat', { minutes: Number(minutes) }, 'settings.success',
                    async () => await heartbeat.refresh() === Number(minutes));
            }}>
                <label htmlFor="ag-minutes">{t('settings.heartbeatMinutes')}</label>
                <input id="ag-minutes" disabled={writing || heartbeat.busy || heartbeat.value === undefined || !!heartbeat.error}
                    inputMode="numeric" value={minutes ?? heartbeat.value ?? ''} onChange={event => edit(event.target.value)}/>
                <button type="submit" disabled={writing || !valid || heartbeat.busy || !!heartbeat.error}>{t('common.save')}</button>
            </form>
            <small>{t('settings.heartbeatHint')}</small>
            {heartbeat.error && <Failure retry={heartbeat.refresh}/>}
            {notice && <small role="status">{t(notice)}</small>}
        </div>
        <Accounts workspace={workspace} onSaved={model.refresh}/>
    </>;
}
