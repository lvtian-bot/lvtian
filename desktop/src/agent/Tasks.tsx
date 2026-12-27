import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AutomaticTask, AutomaticTaskHistory, AutomaticTaskResult } from '../../../src/types/automaticTasks';
import { taskDateTime, taskFrequency, taskResultStatus, taskTimeZone, taskZoneLabel } from '../../../src/utils/automaticTaskPresentation';
import Icon from '../MaterialIcons';
import { request } from '../client';
import { Bar, Failure, useRead, type Connected } from './common';
import { catalog, taskHistory, taskResult, type HistoryPage } from './protocol';

const endpoint = (id: string) => '/api/tasks/' + encodeURIComponent(id);

function Result({ workspace, taskId, messageId }: Connected & { taskId: string; messageId: string }) {
    const { t } = useTranslation();
    const { value, error, busy, refresh } = useRead(async () => taskResult(taskId, messageId,
        await request<{ result: AutomaticTaskResult }>(workspace, endpoint(taskId) + '/result?messageId=' + encodeURIComponent(messageId))));
    useEffect(() => {
        if (busy || error || value?.status !== 'running') return;
        const timer = setTimeout(() => refresh(), 5000);
        return () => clearTimeout(timer);
    }, [busy, error, value, refresh]);
    if (!value && !error) return <small>{t('automaticTasks.loadingResult')}</small>;
    return <>
        {error && <Failure retry={refresh} message={error.status === 404 ? 'automaticTasks.resultUnavailable' : 'automaticTasks.resultFailed'}/>}
        {value && <>
            <strong>{t(value.status === 'running' ? 'subagents.status.running' : 'automaticTasks.' + taskResultStatus(value))}</strong>
            <div className="ag-prose">{value.assistantText.filter(item => item.trim()).join('\n\n') || t('automaticTasks.noResultText')}</div>
            {value.truncated && <small>{t('automaticTasks.truncated')}</small>}
        </>}
    </>;
}

function Schedule({ task }: { task: AutomaticTask }) {
    const { t, i18n } = useTranslation();
    const zone = taskTimeZone(task);
    return <>
        <small>{t('automaticTasks.frequencyWithZone', {
            frequency: taskFrequency(task, t), zone: taskZoneLabel(task, i18n.language),
        })}</small>
        <small>{t('automaticTasks.nextRun', { time: taskDateTime(task.scheduledAt, i18n.language, zone) })}</small>
    </>;
}

function History({ workspace, task }: Connected & { task: AutomaticTask }) {
    const { t, i18n } = useTranslation();
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const load = async (prev?: HistoryPage) => {
        const cursor = prev?.nextBefore ? '&before=' + encodeURIComponent(prev.nextBefore) : '';
        const { history } = await request<{ history: AutomaticTaskHistory }>(workspace, endpoint(task.id) + '/history?limit=20' + cursor);
        return taskHistory(task.id, history, prev);
    };
    const { value, busy, error, refresh } = useRead(load);
    const records: HistoryPage['records'] = value?.records.length ? value.records : task.lastDelivery ? [task.lastDelivery] : [];
    const more = () => refresh(() => load(value));
    return <>
        <h3>{t('automaticTasks.activity')}</h3>
        {records.map((receipt, index) => {
            const id = receipt.messageId;
            const showing = expanded[id] ?? index === 0;
            return <div className="ag-block" key={id}>
                <div className="ag-line"><small>{taskDateTime(receipt.deliveredAt, i18n.language, taskTimeZone(task))}</small>
                    <button aria-expanded={showing} onClick={() => setExpanded({ ...expanded, [id]: !showing })}>
                        {t(showing ? 'automaticTasks.collapse' : 'automaticTasks.result')}</button></div>
                {receipt.prompt !== undefined && receipt.prompt !== task.prompt && <details>
                    <summary>{t('automaticTasks.savedInstruction')}</summary><div className="ag-prose">{receipt.prompt}</div>
                </details>}
                {showing && <Result workspace={workspace} taskId={task.id} messageId={id}/>}
            </div>;
        })}
        {busy && <small>{t('automaticTasks.loadingHistory')}</small>}
        {error ? <Failure message="automaticTasks.historyFailed" retry={more}/>
            : value?.nextBefore ? <button disabled={busy} onClick={more}>{t('automaticTasks.loadMore')}</button>
            : value && (value.earlierRecordsPruned || value.earlierRecordsUnavailable) ? <small>{t('automaticTasks.earlierUnavailable')}</small> : null}
        {!busy && !error && !records.length && <small>{t('automaticTasks.noHistory')}</small>}
    </>;
}

export function TaskList({ workspace }: Connected) {
    const { t } = useTranslation();
    const [selected, select] = useState<string>();
    const [revision, setRevision] = useState(0);
    const { value, busy, error, refresh } = useRead(async () =>
        catalog(await request<{ tasks: AutomaticTask[] }>(workspace, '/api/tasks?view=native')));
    const task = value?.find(item => item.id === selected);
    const reload = async () => { await refresh(); setRevision(n => n + 1); };
    return <>
        <Bar title={task ? t('automaticTasks.detail') : undefined} back={task && (() => select(undefined))} refresh={reload} busy={busy}/>
        {error && <Failure retry={reload} message={error.code === 'native_tasks_unavailable'
            ? 'automaticTasks.disabled' : 'automaticTasks.connectionFailed'}/>}
        {task ? <>
            <h2>{task.title}</h2>
            <h3>{t('automaticTasks.instruction')}</h3>
            <div className="ag-block ag-prose">{task.prompt}</div>
            <h3>{t('automaticTasks.schedule')}</h3>
            <div className="ag-block"><Schedule task={task}/>
                {task.kind === 'rrule' && <div className="ag-prose">{task.rrule}</div>}
                {task.kind === 'cron' && <small>{t('automaticTasks.ruleCron', { expression: task.expression })}</small>}
            </div>
            <History key={task.id + ':' + revision} workspace={workspace} task={task}/>
        </> : <>
            {value?.length === 0 && <div className="ag-empty">{t('automaticTasks.empty')}<small>{t('automaticTasks.emptyHint')}</small></div>}
            {value?.map(item => <button key={item.id} className="ag-entry" onClick={() => select(item.id)}>
                <span><strong>{item.title}</strong><Schedule task={item}/></span><Icon name="chevron-right" size={18}/>
            </button>)}
        </>}
    </>;
}
