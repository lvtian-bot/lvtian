import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolCallState } from '../../shared/chatProtocol';
import { buildChatTurns, groupTurnsByDay } from '../../src/utils/chatTurns';
import { formatChatDate, formatChatTime } from '../../src/utils/chatDate';
import { formatToolSummaryLocalized } from '../../src/utils/toolSummary';
import type { Workspace } from './bridge';
import type { Chat } from './chat';
import type { ToolDetail } from './chatResources';
import { ChatContent, type OpenFile } from './ChatContent';
import Icon from './MaterialIcons';
import { Tasks, Subagents } from './agent';

function Tool({ tool, workspace }: { tool: ToolCallState; workspace: Workspace }) {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const [loaded, setLoaded] = useState<{ source: string; status: ToolCallState['status']; result: ToolDetail | null }>();
    const source = tool.detailMessageId;
    // 状态改变时只重新获取详情，保留本次工具调用的展开状态。
    const detail = loaded && loaded.source === source && loaded.status === tool.status ? loaded.result : undefined;
    useEffect(() => {
        if (!source || !expanded || detail !== undefined) return;
        let active = true;
        window.lvtian.tool(workspace, source, tool.id).catch(() => null).then(value => {
            if (active) setLoaded({ source, status: tool.status, result: value });
        });
        return () => { active = false; };
    }, [workspace, expanded, source, tool.id, tool.status, detail]);
    const input = tool.input ?? detail?.input;
    const output = tool.output ?? detail?.output;
    const status = tool.resultUnknown ? 'workRecords.failed' : tool.status === 'running'
        ? 'assistant.runningAction' : tool.status === 'failed' ? 'assistant.toolStatusFailed' : 'assistant.completedActions';
    return <div className="tool">
        <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <Icon name={expanded ? 'expand-more' : 'chevron-right'} size={19}/>
            <span>{formatToolSummaryLocalized(tool, t)}</span>
            <small className={tool.resultUnknown ? 'failed' : tool.status}>{t(status)}</small>
        </button>
        {expanded && <div className="tool-body">
            <strong>{tool.name}</strong>
            {tool.summary && <><small>{t('assistant.toolDetailSummary')}</small><pre>{tool.summary}</pre></>}
            {source && detail === undefined && <small>{t('common.loading')}</small>}
            {detail === null && <button onClick={() => setLoaded(undefined)}>{t('common.retry')}</button>}
            {input !== undefined && <><small>{t('assistant.toolDetailInput')}</small><pre>{JSON.stringify(input, null, 2)}</pre></>}
            {output !== undefined && <><small>{t('assistant.toolDetailOutput')}</small><pre>{output}</pre></>}
        </div>}
    </div>;
}

interface Props {
    state: Chat;
    workspace: Workspace;
    close: () => void;
    open: OpenFile;
    earlier: () => void;
    loading: boolean;
    failed: boolean;
}

export function WorkRecords({ state, workspace, close, open, earlier, loading, failed }: Props) {
    const { t, i18n } = useTranslation();
    const [tab, switchTo] = useState(0);
    const labels = ['workRecords.title', 'automaticTasks.title', 'subagents.title'];
    const [selected, select] = useState<string>();
    const turns = useMemo(() => buildChatTurns(state.messages), [state.messages]);
    const groups = useMemo(() => groupTurnsByDay(turns), [turns]);
    const turn = turns.find(item => item.id === selected);
    const bar = useRef<HTMLButtonElement>(null);
    const detailOpen = !!turn;
    useEffect(() => { bar.current?.focus(); }, [detailOpen]);
    const time = (date: number) => formatChatTime(date, i18n.language);
    const tools = (items: ToolCallState[]) => items.map(tool =>
        <Tool key={tool.id} tool={tool} workspace={workspace}/>);
    return <aside className="work" aria-label={t('workRecords.title')} onKeyDown={e => {
        if (e.key === 'Escape') turn ? select(undefined) : close();
    }}>
        <div className="panel-head">
            {turn && <button onClick={() => select(undefined)} aria-label={t('common.back')}>
                <Icon name="arrow-back" size={20}/></button>}
            <strong>{t(labels[tab])}</strong>
            <button ref={bar} onClick={close} aria-label={t('common.close')}><Icon name="close" size={21}/></button>
        </div>
        {!turn && <div className="work-tabs">
            {labels.map((label, index) => <button key={label} aria-pressed={index === tab}
                onClick={() => { select(undefined); switchTo(index); }}>{t(label)}</button>)}
        </div>}
        {tab !== 0 && <div className="work-module">
            {tab === 1 ? <Tasks workspace={workspace} online={state.phase === 'online'}/>
                : <Subagents workspace={workspace} open={open} online={state.phase === 'online'}/>}
        </div>}
        <div className="work-list" hidden={!!turn || tab !== 0}>
            {groups.length === 0 && <p>{t('workRecords.empty')}</p>}
            {groups.map(group => <section key={group.key}>
                <h3>{formatChatDate(group.date, Date.now(), i18n.language, t)}</h3>
                {group.data.map(item => <button key={item.id} className="work-row" onClick={() => select(item.id)}>
                    <strong>{item.title || t('workRecords.untitled')}</strong>
                    <small>{time(item.status === 'running' ? item.startedAt : item.completedAt)}</small>
                    <span>{item.summary || (item.tools.length ? t('workRecords.toolCount', { count: item.tools.length }) : '')}</span>
                    {item.status !== 'done' && <small className={item.status === 'running' ? 'running' : 'failed'}>
                        {t(item.status === 'running' ? 'workRecords.running' : 'workRecords.failed')}</small>}
                </button>)}
            </section>)}
            {state.before && <button className="older" disabled={loading || state.phase !== 'online'} onClick={earlier}>
                {t(loading ? 'common.loading' : failed ? 'common.retry' : 'desktop.earlier')}</button>}
        </div>
        {turn && <div className="work-detail" key={turn.id}>
            <h2>{turn.title || t('workRecords.untitled')}</h2>
            <small className={turn.status === 'error' ? 'failed' : turn.status}>
                {t(turn.status === 'running' ? 'workRecords.running' : turn.status === 'error'
                    ? 'workRecords.failed' : 'assistant.completedActions')} · {time(turn.startedAt)}
            </small>
            <h3>{t('workRecords.steps')}</h3>
            {!turn.tools.length && <small>{t('workRecords.noTools')}</small>}
            {turn.toolGroups ? turn.toolGroups.map(group => <details key={group.id}>
                <summary>{group.title} · {t('workRecords.toolCount', { count: group.tools.length })}
                    {group.tools.some(item => item.status === 'failed') && ' · ' + t('workRecords.groupHasFailure')}</summary>
                {tools(group.tools)}
            </details>) : tools(turn.tools)}
            <h3>{t('workRecords.conclusion')}</h3>
            {turn.answer || turn.replyImages?.length
                ? <ChatContent content={turn.answer} images={turn.replyImages} open={open}/>
                : <small>{t(turn.status === 'running' ? 'workRecords.inProgressHint' : 'workRecords.noAnswer')}</small>}
        </div>}
    </aside>;
}
