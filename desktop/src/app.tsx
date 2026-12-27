import React, { useEffect, useMemo, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import zh from '../../src/locales/zh.json';
import en from '../../src/locales/en.json';
import { validateAssistantServerUrl } from '../../src/utils/assistantEndpointPolicy';
import { AppColorsContext } from '../../src/utils/appearance';
import { colors, darkColors } from '../../src/utils/theme';
import { ChatConnectionGuide } from '../../src/components/ChatSurfaces';
import { SettingsRow, SettingsGroup, SettingsGroupLabel } from '../../src/components/settings/SettingsRow';
import { SettingsPrimaryButton } from '../../src/components/settings/SettingsPrimaryButton';
import { SettingsFieldInput } from '../../src/components/settings/SettingsFieldInput';
import Icon from './MaterialCommunityIcons';
import { useSettingsFont } from './useSettingsFont';
import { initial, reduce } from './chat';
import { UpdateSettings, updateText } from './UpdateSettings';

import { useChatCache } from './chat/cache';
import { chatLabels } from './chat/labels';
import { usePreferences } from './preferences';
import { AgentSettings, Connectors } from './agent';
import { Flash, FlashSettings, Space } from './space';
import { AppSettings, About } from './PreferencesPage';
import { Recordings, RecordingSettings, recordingText } from './recordings';
import { FileDialog, desktopText, type Target } from './ChatContent';
import { Conversation } from './Conversation';
import type { Desktop, Phase, Workspace } from './bridge';
import './style.css';

const api = window.lvtian;
type Info = Awaited<ReturnType<Desktop['info']>>;
const statusKeys: Record<Phase, string> = {
    offline: 'assistant.statusDisconnected', connecting: 'assistant.headerConnecting', syncing: 'assistant.headerUpdating',
    retrying: 'assistant.statusReconnecting', unauthorized: 'assistant.headerAuthError', failed: 'assistant.connectionFailed',
    online: 'assistant.statusConnected', invalid: 'assistant.invalidServerUrl', insecure: 'assistant.publicHttpsRequired',
    storage: 'assistant.credentialsReadFailed',
};

function ConnectionSettings({ info, phase, verify, pending }: {
    info: Info; phase: Phase; verify: (url: string) => void; pending: boolean;
}) {
    const { t } = useTranslation();
    const [address, setAddress] = useState(info.address);
    const [showKey, setShowKey] = useState(false);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const submit = () => {
        const result = validateAssistantServerUrl(address, { allowDefaultScheme: true });
        if (!result.ok) return setError(result.reason === 'invalid_url' ? statusKeys.invalid : statusKeys.insecure);
        setError('');
        verify(address);
    };
    const busy = phase === 'connecting' || phase === 'syncing';
    useEffect(() => {
        if (!notice) return;
        const timeout = setTimeout(() => setNotice(''), 2300);
        return () => clearTimeout(timeout);
    }, [notice]);
    const copy = async () => {
        const copied = await api.copyKey().catch(() => false);
        setNotice(copied ? 'assistant.publicKeyCopied' : 'assistant.clipboardFail');
    };
    return <>
        <SettingsGroupLabel plain>{t('settings.serverConfig')}</SettingsGroupLabel>
        <SettingsGroup>
            <div className="field" onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && !busy) submit();
            }}>
                <SettingsFieldInput label={t('assistant.serverUrl')} placeholder={t('assistant.serverUrlPlaceholder')}
                    value={address} onChangeText={value => { setAddress(value); setError(''); }} editable={!busy}/>
            </div>
            <SettingsRow icon="key-outline" title={t('assistant.devicePublicKey')}
                value={info.fingerprint} onPress={() => setShowKey(!showKey)} />
            {showKey && <code className="key">{info.publicKey}</code>}
            <SettingsRow icon="content-copy" title={t('assistant.copyPublicKey')} onPress={copy}/>
            <SettingsPrimaryButton label={t('settings.verifyConnection')} appearance="row" icon="check-circle-outline"
                onPress={submit} loading={busy}/>
        </SettingsGroup>
        <p>{t('assistant.publicKeyHint')}</p>
        <p role="status">{t(notice || error || statusKeys[phase])}</p>
        <button className="renew" disabled={busy || pending} onClick={async () => {
            if (window.confirm(t('assistant.regenerateKeyDesc') + '\n' + t('desktop.renewWarning')) && !await api.renew().catch(() => false)) {
                setError('assistant.credentialsReadFailed');
            }
        }}>{t('assistant.regenerateKey')}</button>
    </>;
}

const tabs = [
    ['chat', 'tabs.chat', 'chat-outline', 'chat'],
    ['space', 'tabs.space', 'cube-outline', 'cube'],
    ['recordings', 'recordings.title', 'microphone-outline', 'microphone'],
    ['flash', 'tabs.timeline', 'lightning-bolt-outline', 'lightning-bolt'],
    ['me', 'tabs.me', 'account-outline', 'account'],
] as const;
type Tab = typeof tabs[number][0];
const pages = [
    ['server', 'settings.serverConfig', 'server'],
    ['agent', 'settings.agentConfig', 'robot-outline'],
    ['connectors', 'connectors.title', 'connection'],
    ['flash', 'settings.flashNoteConfig', 'lightning-bolt-outline'],
    ['recording', 'recordings.settings', 'microphone-outline'],
    ['app', 'settings.appSettings', 'cog-outline'],
    ['about', 'about.title', 'information-outline'],
] as const;
type Page = typeof pages[number][0];

function useAppearance() {
    const prefs = usePreferences();
    const [palette, setPalette] = useState(colors);
    useEffect(() => {
        const system = matchMedia('(prefers-color-scheme: dark)');
        function update() {
            const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && system.matches);
            const style = document.documentElement.style;
            style.colorScheme = dark ? 'dark' : 'light';
            setPalette(dark ? darkColors : colors);
            for (const [key, value] of Object.entries(dark ? darkColors : colors)) style.setProperty('--' + key, value);
            style.setProperty('--avatar-size', prefs.avatarSize + 'px');
            style.setProperty('--body-size', (prefs.size === 'large' ? 18 : prefs.size === 'small' ? 14 : 16) + 'px');
        }
        update();
        system.addEventListener('change', update);
        return () => system.removeEventListener('change', update);
    }, [prefs]);
    useEffect(() => {
        const lang = prefs.language === 'system' ? (navigator.language.startsWith('zh') ? 'zh' : 'en') : prefs.language;
        i18n.changeLanguage(lang).then(() => {
            document.documentElement.lang = lang;
            api.trayLanguage?.(lang);
            document.title = prefs.name || i18n.t('about.appName');
        });
    }, [prefs.language, prefs.name]);
    return { prefs, palette };
}

function App() {
    const { t } = useTranslation();
    const { prefs, palette } = useAppearance();
    const [info, setInfo] = useState<Info>();
    const [tab, setTab] = useState<Tab>('chat');
    const [page, setPage] = useState<Page>();
    const [target, open] = useState<Target>();
    const [article, setArticle] = useState<{filePath: string; title: string; workspace: Workspace}>();
    const [locate, setLocate] = useState<{id: string; workspace: Workspace}>();
    const [state, dispatch] = useReducer(reduce, initial);
    useChatCache(state, dispatch);
    const metrics = useSettingsFont();
    const online = state.phase === 'online' && state.synced;
    const workspace = useMemo(() => ({ address: state.address, scope: state.scope }), [state.address, state.scope]);
    const identity = JSON.stringify(workspace);
    const verifying = React.useRef(false);
    const current = React.useRef(workspace);
    useEffect(() => { current.current = workspace; }, [workspace]);
    useEffect(() => { open(undefined); setArticle(undefined); setLocate(undefined); }, [workspace]);
    useEffect(() => { if (!online) open(undefined); }, [online]);
    useEffect(() => {
        const unsubscribe = api.listen(event => {
            if (event.type === 'connection' && event.phase === 'online') {
                setInfo(old => old && { ...old, address: event.address });
            }
            dispatch(event);
        });
        const clicked = api.onNotice?.((origin, id) => {
            const here = current.current;
            if (origin.address !== here.address || origin.scope !== here.scope) return;
            setTab('chat');
            setLocate({ id, workspace: here });
        });
        api.info().then(data => {
            setInfo(data);
            if (data.address) api.connect(data.address);
        }).catch(() => dispatch({ type: 'connection', address: '', phase: 'storage' }));
        return () => { unsubscribe(); clicked?.(); };
    }, []);
    const lastReply = React.useRef<string | undefined>(undefined);
    useEffect(() => {
        const reply = state.messages.findLast(m => m.role === 'assistant');
        const previous = lastReply.current;
        lastReply.current = reply?.status === 'processing' ? reply.id : undefined;
        if (!online || !previous || reply?.id !== previous || reply.status === 'processing'
            || (tab === 'chat' && document.hasFocus()) || !prefs.notifications) return;
        api.notice(workspace, reply.id, prefs.name || t('chatNotifications.title'),
            prefs.preview && reply.content ? reply.content.slice(0, 200) : t('chatNotifications.newMessage'));
    }, [state.messages, online, prefs, t, tab, workspace]);
    useEffect(() => {
        if (verifying.current && online) {
            setTab('chat');
            setPage(undefined);
            verifying.current = false;
        }
    }, [online]);
    const active = online || !!state.messages.length || !!state.outbox.length || !!state.scope;
    const configure = () => { setPage('server'); setTab('me'); };
    const services = { workspace, online, open, discuss: (filePath: string, title: string) => {
        setArticle({ filePath, title, workspace });
        setTab('chat');
    } };
    const available = !!state.scope || online;
    const disconnected = <div className="notice"><p>{t(statusKeys[state.phase])}</p>
        <button onClick={configure}>{t('assistant.goToConfig')}</button></div>;
    const menu = pages.find(row => row[0] === page);
    return <AppColorsContext.Provider value={palette}>
        <nav>
            {tabs.map(([name, label, icon, chosen]) => <button key={name} className={name === 'recordings' ? 'recording-nav' : undefined} aria-label={t(label)} title={t(label)}
                aria-pressed={tab === name} onClick={() => { setTab(name); setPage(undefined); }}>
                <Icon size={24} name={tab === name ? chosen : icon}/>
                <span>{t(label)}</span>
            </button>)}
        </nav>
        <main>
            {!info && state.phase === 'storage' ? <div className="notice">
                <p>{t(statusKeys.storage)}</p>
                <button onClick={() => location.reload()}>{t('common.retry')}</button>
            </div> : !info ? null : <>
                {tab === 'me' && <section className="settings" key={identity + page}>
                    <div className="settings-heading">
                        {menu && <button onClick={() => setPage(undefined)} aria-label={t('common.back')}>
                            <Icon name="arrow-left" size={22}/></button>}
                        <h1>{t(menu?.[1] ?? 'tabs.me')}</h1>
                    </div>
                    {!page && <>
                        <SettingsGroup>{pages.map(([id, label, icon], index) => <SettingsRow key={id}
                            icon={icon} title={t(label)} last={index === pages.length - 1}
                            value={id === 'server' ? t(statusKeys[state.phase]) : undefined}
                            onPress={() => setPage(id)}/>)}</SettingsGroup>
                        <div className="update-block"><UpdateSettings/></div>
                    </>}
                    {page === 'server' && <ConnectionSettings info={info} phase={state.phase} pending={!!state.outbox.length}
                        verify={address => { verifying.current = true; api.connect(address); }}/>}
                    {page === 'app' && <AppSettings/>}
                    {page === 'about' && <About/>}
                    {page === 'flash' && (available ? <FlashSettings {...services}/> : disconnected)}
                    {page === 'recording' && (online ? <RecordingSettings workspace={workspace}/> : disconnected)}
                    {page === 'agent' && (online ? <AgentSettings {...services}/> : disconnected)}
                    {page === 'connectors' && (online ? <Connectors {...services}/> : disconnected)}
                </section>}
                <div className="tab-page" hidden={tab !== 'space'} key={'space'+identity}>
                    {available ? <Space {...services}/> : tab === 'space' && disconnected}
                </div>
                <div className="tab-page" hidden={tab !== 'flash'} key={'flash'+identity}>
                    {available ? <Flash {...services}/> : tab === 'flash' && disconnected}
                </div>
                <div className="tab-page" hidden={tab !== 'recordings'}>
                    <Recordings workspace={workspace} online={online} visible={tab === 'recordings'} fingerprint={info.fingerprint}
                        settings={() => { setTab('me'); setPage('recording'); }} open={open}/>
                </div>
                <div className="chat" hidden={tab !== 'chat'}>
                    {active ? <Conversation state={state} dispatch={dispatch} visible={tab === 'chat'} key={identity}
                        article={article?.workspace === workspace ? article : undefined}
                        onArticleConsumed={() => setArticle(undefined)} locate={locate?.workspace === workspace ? locate.id : undefined}
                        onLocated={() => setLocate(undefined)}
                        status={online ? '' : t(statusKeys[state.phase])} configure={configure}/> :
                        state.phase === 'offline' ? <ChatConnectionGuide metrics={metrics} onConfigure={configure}/> : disconnected}
                </div>
                {target && <FileDialog key={JSON.stringify(target)} target={target} workspace={workspace}
                    close={() => open(undefined)} open={open}/>}
            </>}
        </main>
    </AppColorsContext.Provider>;
}

i18n.use(initReactI18next).init({
    lng: navigator.language.startsWith('zh') ? 'zh' : 'en', fallbackLng: 'zh',
    resources: {
        zh: { translation: { ...zh, desktopChat: chatLabels.zh, desktopRecording: recordingText.zh, desktop: desktopText.zh, desktopUpdate: updateText.zh } },
        en: { translation: { ...en, desktopChat: chatLabels.en, desktopRecording: recordingText.en, desktop: desktopText.en, desktopUpdate: updateText.en } },
    },
    interpolation: { escapeValue: false },
}).then(() => {
    document.documentElement.lang = i18n.language;
    document.title = i18n.t('about.appName');
    for (const [key, color] of Object.entries(colors)) document.documentElement.style.setProperty('--' + key, color);
    createRoot(document.getElementById('root')!).render(<App />);
});
