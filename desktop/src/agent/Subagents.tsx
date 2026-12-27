import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SubagentDetail, SubagentSummary } from '../../../shared/subagentProtocol';
import Icon from '../MaterialIcons';
import { request } from '../client';
import { Bar, Failure, useRead, type Connected } from './common';
import { agentDetail, mergeActivity, validAgent } from './protocol';

const endpoint = '/api/subagents';

function Detail({ workspace, id, back }: Connected & { id: string; back: () => void }) {
    const { t } = useTranslation();
    const [stop, setStop] = useState<'idle' | 'requesting' | 'waiting' | 'failed' | 'unconfirmed'>('idle');
    const load = useCallback(async (before?: number) => {
        const path = endpoint + '?id=' + encodeURIComponent(id) + (before === undefined ? '' : '&before=' + before);
        return agentDetail(id, await request<SubagentDetail>(workspace, path), before);
    }, [id, workspace]);
    const { value, busy, error, refresh } = useRead(load);
    const running = value?.agent.status === 'running';
    const stopping = stop === 'requesting' || stop === 'waiting';
    const earlier = () => refresh(async () => {
        if (!value || value.nextBefore === undefined) return load();
        return mergeActivity(await load(value.nextBefore), value);
    });
    // 新一页和已载入记录重叠时合并。执行记录增长超过一页时保留新页的游标，以便向前翻阅。
    const reload = useCallback(() => refresh(async () => {
        const next = await load();
        if (!value || value.throughSeq === undefined || next.throughSeq === undefined
            || next.throughSeq < value.throughSeq || (next.nextBefore !== undefined && next.nextBefore > value.throughSeq + 1)) return next;
        return mergeActivity(value, next);
    }), [value, load, refresh]);
    useEffect(() => {
        if (!running || busy || error || stop === 'requesting') return;
        const resume = () => { if (document.visibilityState === 'visible') reload(); };
        const timer = setTimeout(resume, stopping ? 1500 : 5000);
        document.addEventListener('visibilitychange', resume);
        return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
    }, [running, busy, error, reload, stop, stopping]);
    useEffect(() => {
        if (!running || stop !== 'waiting') return;
        const timer = setTimeout(() => setStop('unconfirmed'), 30000);
        return () => clearTimeout(timer);
    }, [running, stop]);
    const stopAgent = async () => {
        if (!running || stopping || !window.confirm(t('subagents.stopConfirmTitle') + '\n' + t('subagents.stopConfirmMessage'))) return;
        setStop('requesting');
        try {
            const result = await request<{ accepted: boolean }>(workspace, endpoint + '/stop', { id });
            setStop(result.accepted === true ? 'waiting' : 'failed');
        } catch { setStop('failed'); }
        reload();
    };
    const reason = value?.endReason && t('subagents.reason.' + value.endReason, { defaultValue: '' });
    return <>
        <Bar title={t('subagents.detail')} back={back} refresh={reload} busy={busy}/>
        {error && <Failure retry={reload}/>}
        {value && <>
            <h2>{value.agent.title || t('subagents.untitled')}</h2>
            <div className="ag-line"><strong>{t('subagents.status.' + value.agent.status)}</strong>
                {running && <button className="ag-danger" disabled={stopping} onClick={stopAgent}>
                    {t(stopping ? 'subagents.stopping' : 'subagents.stop')}</button>}
            </div>
            {reason && <small>{reason}</small>}
            {running && (stop === 'failed' || stop === 'unconfirmed') && <div role="alert">
                {t(stop === 'failed' ? 'subagents.stopFailed' : 'subagents.stopUnconfirmed')}</div>}
            {value.nextBefore !== undefined && <button onClick={earlier} disabled={busy}>{t('subagents.earlier')}</button>}
            {!value.activity.length && <small>{t('subagents.emptyDetail')}</small>}
            {value.activity.map(item => <div key={item.seq} className="ag-block">
                <small>{t('subagents.activity.' + item.type)}</small>
                {item.type === 'tool' ? <details><summary>{item.text.split('\n', 1)[0].slice(0, 90)}</summary>
                    <div className="ag-prose">{item.text}</div></details> : <div className="ag-prose">{item.text}</div>}
            </div>)}
        </>}
    </>;
}

export function AgentList({ workspace }: Connected) {
    const { t, i18n } = useTranslation();
    const [selected, select] = useState<string>();
    const { value, busy, error, refresh } = useRead(async () => {
        const { agents } = await request<{ agents: SubagentSummary[] }>(workspace, endpoint);
        if (!Array.isArray(agents) || !agents.every(validAgent)) throw new Error('invalid_agents');
        return agents;
    });
    useEffect(() => {
        if (selected || busy || error) return;
        const timer = setTimeout(() => { if (document.visibilityState === 'visible') refresh(); }, 10000);
        const resume = () => { if (document.visibilityState === 'visible') refresh(); };
        document.addEventListener('visibilitychange', resume);
        return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
    }, [selected, busy, error, refresh]);
    if (selected) return <Detail workspace={workspace} id={selected} back={() => { select(undefined); refresh(); }}/>;
    return <>
        <Bar busy={busy} refresh={refresh}/>
        {error && <Failure retry={refresh}/>}
        {value?.length === 0 && <div className="ag-empty">{t('subagents.empty')}</div>}
        {value?.map(agent => <button key={agent.id} className="ag-entry" onClick={() => select(agent.id)}>
            <span><strong>{agent.title || t('subagents.untitled')}</strong>
                <small>{t('subagents.status.' + agent.status)} · {new Date(agent.endedAt ?? agent.startedAt ?? agent.updatedAt)
                    .toLocaleString(i18n.language)}</small></span><Icon name="chevron-right" size={18}/>
        </button>)}
    </>;
}
