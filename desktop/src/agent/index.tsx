import React from 'react';
import { useTranslation } from 'react-i18next';
import { Settings } from './Settings';
import { Google } from './Connectors';
import { TaskList } from './Tasks';
import { AgentList } from './Subagents';
import type { Connected } from './common';
import './agent.css';

function page<T extends Connected>(Content: React.ComponentType<T>, secure = false) {
    return function AgentPage(props: T & { online: boolean }) {
        const { workspace, online } = props;
        const { t } = useTranslation();
        return <div className="ag-page">
            {!online ? <div className="ag-empty">{t('pageRefresh.offline')}</div>
                : secure && !workspace.address.startsWith('https://') ? <p>{t('modelCredentials.httpsRequired')}</p>
                : <Content key={JSON.stringify([workspace.address, workspace.scope])} {...props}/>}
        </div>;
    };
}
export const Tasks = page(TaskList);
export const Subagents = page(AgentList);
export const AgentSettings = page(Settings);
export const Connectors = page(Google, true);
