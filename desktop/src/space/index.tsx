import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../MaterialCommunityIcons';
import { Files, type Location } from './Files';
import { Moments } from './Moments';
import { Top, type Props } from './ui';
import './space.css';

export { Flash, FlashSettings } from './Flash';

const sections = [
    [{ label: 'tabs.moments', icon: 'text-box-outline' }],
    [
        { label: 'tabs.files', icon: 'folder-outline' },
        { label: 'space.workspace', icon: 'folder-open-outline', workspace: true },
        { label: 'space.permanentNotes', icon: 'notebook-outline', path: '~/nascence/8-永久笔记' },
    ],
    [
        { label: 'space.instructions', icon: 'clipboard-text-outline', workspace: true, file: 'AGENTS.md' },
        { label: 'space.profile', icon: 'account-outline', workspace: true, file: 'USER.md' },
        { label: 'space.memory', icon: 'brain', workspace: true, file: 'MEMORY.md' },
        { label: 'space.identity', icon: 'card-account-details-outline', workspace: true, file: 'IDENTITY.md' },
        { label: 'space.persona', icon: 'robot-outline', workspace: true, file: 'SOUL.md' },
    ],
] as const;

function Home(props: Props) {
    const { t } = useTranslation();
    const [location, go] = useState<Location>();
    const back = () => go(undefined);
    if (location?.label === 'tabs.moments') return <Moments {...props} back={back}/>;
    if (location) return <Files {...props} location={location} back={back}/>;
    return <section className="sp-page sp-home">
        <Top title={t('tabs.space')}/>
        {sections.map(group => <div className="sp-group" key={group[0].label}>
            {group.map(item => <button className="sp-row" key={item.label} onClick={() => go(item)}>
                <Icon name={item.icon} size={21}/><span>{t(item.label)}</span><Icon name="chevron-right" size={18}/>
            </button>)}
        </div>)}
    </section>;
}

export function Space(props: Props) {
    return <Home key={JSON.stringify([props.workspace.address, props.workspace.scope])} {...props}/>;
}
