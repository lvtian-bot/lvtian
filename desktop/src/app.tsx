import React, { useEffect, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import zh from '../../src/locales/zh.json';
import en from '../../src/locales/en.json';
import { validateAssistantServerUrl } from '../../src/utils/assistantEndpointPolicy';
import { colors } from '../../src/utils/theme';
import { ChatConnectionGuide } from '../../src/components/ChatSurfaces';
import { SettingsRow, SettingsGroup, SettingsGroupLabel } from '../../src/components/settings/SettingsRow';
import { SettingsPrimaryButton } from '../../src/components/settings/SettingsPrimaryButton';
import { SettingsFieldInput } from '../../src/components/settings/SettingsFieldInput';
import Icon from './MaterialCommunityIcons';
import { useSettingsFont } from './useSettingsFont';
import { initial, reduce } from './chat';
import { UpdateSettings, updateText } from './UpdateSettings';
import { desktopText } from './ChatContent';
import { Conversation } from './Conversation';
import type { Desktop, Phase } from './bridge';
import './style.css';

const api = window.lvtian;
type Info = Awaited<ReturnType<Desktop['info']>>;
const statusKeys: Record<Phase, string> = {
    offline: 'assistant.statusDisconnected', connecting: 'assistant.headerConnecting', syncing: 'assistant.headerUpdating',
    retrying: 'assistant.statusReconnecting', unauthorized: 'assistant.headerAuthError', failed: 'assistant.connectionFailed',
    online: 'assistant.statusConnected', invalid: 'assistant.invalidServerUrl', insecure: 'assistant.publicHttpsRequired',
    storage: 'assistant.credentialsReadFailed',
};

function Settings({ info, phase, verify }: { info: Info; phase: Phase; verify: (url: string) => void }) {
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
    return <section className="settings">
        <h1>{t('tabs.me')}</h1>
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
        <UpdateSettings/>
    </section>;
}

function App() {
    const { t } = useTranslation();
    const [info, setInfo] = useState<Info>();
    const [me, setMe] = useState(false);
    const [state, dispatch] = useReducer(reduce, initial);
    const metrics = useSettingsFont();
    useEffect(() => {
        const unsubscribe = api.listen(event => {
            if (event.type === 'connection' && event.phase === 'online') {
                setInfo(old => old && { ...old, address: event.address });
            }
            dispatch(event);
        });
        api.info().then(data => {
            setInfo(data);
            if (data.address) api.connect(data.address);
        }).catch(() => dispatch({ type: 'connection', address: '', phase: 'storage' }));
        return unsubscribe;
    }, []);
    const verifying = React.useRef(false);
    useEffect(() => {
        if (verifying.current && state.phase === 'online') {
            setMe(false);
            verifying.current = false;
        }
    }, [state.phase]);
    const ready = state.phase === 'online';
    const active = ready || !!state.messages.length || !!state.pending || !!state.scope;
    return <>
        <nav>
            {(['chat', 'me'] as const).map(tab => {
                const selected = me === (tab === 'me');
                return <button key={tab} title={t('tabs.' + tab)} aria-label={t('tabs.' + tab)}
                    aria-pressed={selected} onClick={() => setMe(tab === 'me')}>
                    <Icon size={25} name={tab === 'chat' ? selected ? 'chat' : 'chat-outline' : selected ? 'account' : 'account-outline'} />
                </button>;
            })}
        </nav>
        <main>
            {!info && state.phase === 'storage' ? <div className="notice">
                <p>{t(statusKeys.storage)}</p>
                <button onClick={() => location.reload()}>{t('common.retry')}</button>
            </div> : !info ? null : <>
                {me && <Settings info={info} phase={state.phase} verify={address => {
                    verifying.current = true;
                    api.connect(address);
                }}/>}
                <div className="chat" hidden={me}>
                    {active ? <Conversation state={state} dispatch={dispatch} visible={!me} key={JSON.stringify([state.address, state.scope])}
                        status={ready ? '' : t(statusKeys[state.phase])} configure={() => setMe(true)}/> :
                        state.phase === 'offline' ? <ChatConnectionGuide metrics={metrics} onConfigure={() => setMe(true)}/> :
                        <div className="notice"><p>{t(statusKeys[state.phase])}</p>
                            <button onClick={() => setMe(true)}>{t('assistant.goToConfig')}</button>
                        </div>}
                </div>
            </>}
        </main>
    </>;
}

i18n.use(initReactI18next).init({
    lng: navigator.language.startsWith('zh') ? 'zh' : 'en', fallbackLng: 'zh',
    resources: {
        zh: { translation: { ...zh, desktop: desktopText.zh, desktopUpdate: updateText.zh } },
        en: { translation: { ...en, desktop: desktopText.en, desktopUpdate: updateText.en } },
    },
    interpolation: { escapeValue: false },
}).then(() => {
    document.documentElement.lang = i18n.language;
    document.title = i18n.t('about.appName');
    for (const [key, color] of Object.entries(colors)) document.documentElement.style.setProperty('--' + key, color);
    createRoot(document.getElementById('root')!).render(<App />);
});
