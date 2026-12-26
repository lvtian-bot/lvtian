import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccountUsageSnapshot } from '../../../shared/accountUsageProtocol';
import { request } from '../client';
import { Bar, Failure, useActive, useRead, type Connected } from './common';
import { authorization, devicePage, type Authorization } from './protocol';

const credentials = '/api/model-credentials';
const usagePath = '/api/account-usage?scope=all';
type Status = { chatgptConfigured: boolean; deepseekConfigured: boolean };
type EditProps = Connected & { close: () => void; saved: () => void };

function ChatLogin({ workspace, close, saved }: EditProps) {
    const { t } = useTranslation();
    const active = useActive();
    const [attempt, setAttempt] = useState<Authorization>();
    const [busy, setBusy] = useState(false);
    const [notice, notify] = useState('');
    const pending = attempt?.status === 'starting' || attempt?.status === 'waiting';
    const accept = useCallback((value: Authorization) => {
        if (value.status === 'authorized') { saved(); return; }
        setAttempt(value);
        if (value.status === 'failed') notify('authorizationFailed');
        if (value.status === 'expired' || value.status === 'cancelled') notify('authorizationExpired');
    }, [saved]);
    const id = attempt?.id;
    useEffect(() => {
        if (!id || !pending || busy) return;
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
            if (!id || disposed) return;
            try {
                const result = authorization(await request<Authorization>(workspace,
                    credentials + '/chatgpt?id=' + encodeURIComponent(id)), id);
                if (disposed) return;
                notify(previous => previous === 'requestFailed' ? '' : previous);
                accept(result);
                if (result.status !== 'starting' && result.status !== 'waiting') return;
            } catch (err) {
                if (disposed) return;
                if ((err as { status?: number }).status === 404) { accept({ id, status: 'expired' }); return; }
                notify('requestFailed');
            }
            timer = setTimeout(poll, 2000);
        }
        timer = setTimeout(poll, 2000);
        return () => { disposed = true; clearTimeout(timer); };
    }, [workspace, id, pending, busy, accept]);
    const act = async (cancel: boolean) => {
        if (busy) return;
        if (cancel && (!pending || !id)) { close(); return; }
        setBusy(true);
        notify('');
        try {
            const path = credentials + '/chatgpt' + (cancel ? '/cancel?id=' + encodeURIComponent(id!) : '');
            const result = authorization(await request<Authorization>(workspace, path, {}), cancel ? id : undefined);
            if (!active.current) return;
            if (cancel && result.status !== 'authorized') close();
            else accept(result);
        } catch (err) {
            if (cancel && (err as { status?: number }).status === 404) close();
            else notify('requestFailed');
        } finally { setBusy(false); }
    };
    return <div className="ag-auth">
        {attempt?.status === 'waiting' && <>
            <small>{t('modelCredentials.deviceHint')}</small>
            <div className="ag-line"><code>{attempt.code}</code>
                <button onClick={async () => notify(await window.lvtian.copyText(attempt.code).catch(() => false) ? 'copied' : 'copyFailed')}>
                    {t('modelCredentials.copy')}</button>
                <button onClick={async () => { if (!await window.lvtian.browse(devicePage).catch(() => false)) notify('browserFailed'); }}>
                    {t('modelCredentials.openChatGpt')}</button>
            </div>
        </>}
        {attempt?.status === 'starting' && <small>{t('modelCredentials.startingAuth')}</small>}
        {notice && <small role="status">{t('modelCredentials.' + notice)}</small>}
        <div className="ag-line">
            <button disabled={busy} onClick={() => act(true)}>{t('common.cancel')}</button>
            {!pending && <button disabled={busy} onClick={() => act(false)}>{t('modelCredentials.loginChatGpt')}</button>}
        </div>
    </div>;
}

function DeepSeek({ workspace, close, saved }: EditProps) {
    const { t } = useTranslation();
    const [busy, setBusy] = useState(false);
    const [failure, fail] = useState('');
    const active = useActive();
    return <form className="ag-auth" onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        const input = event.currentTarget.elements.namedItem('apiKey') as HTMLInputElement;
        const apiKey = input.value.trim();
        if (!/^[!-~]{1,1024}$/.test(apiKey)) { fail('invalidKey'); return; }
        input.value = '';
        setBusy(true);
        fail('');
        try {
            const { result } = await request<{ result: string }>(workspace, credentials + '/deepseek', { apiKey });
            if (!active.current) return;
            if (result === 'saved') saved();
            else fail(result === 'invalid_key' ? 'invalidKey' : result === 'busy' ? 'busy' : 'validationFailed');
        } catch { fail('requestFailed'); }
        finally { setBusy(false); }
    }}>
        <small>{t('modelCredentials.keyHint')}</small>
        <input type="password" name="apiKey" autoComplete="off" disabled={busy} required maxLength={1024}
            aria-label={t('modelCredentials.apiKey')} placeholder={t('modelCredentials.keyPlaceholder')}/>
        {failure && <small role="alert">{t('modelCredentials.' + failure)}</small>}
        <div className="ag-line"><button disabled={busy} type="button" onClick={close}>{t('common.cancel')}</button>
            <button type="submit" disabled={busy}>{t('modelCredentials.verifyAndSave')}</button></div>
    </form>;
}

function AccountRows({ value }: { value: AccountUsageSnapshot }) {
    const { t } = useTranslation();
    const chat = value.chatgpt;
    if (!chat) return null;
    if (chat.status === 'auth_expired') return <small>{t('modelCredentials.chatGptAuthExpired')}</small>;
    if (chat.status === 'rate_limited') return <small>{t('accountUsage.badgePaused')}</small>;
    if (chat.status === 'error') return <small>{t('pageRefresh.syncFailed')}</small>;
    if (chat.status !== 'ok') return null;
    return <>
        {chat.planType && <small>{t('modelCredentials.signedInPlan', { plan: chat.planType })}</small>}
        {chat.windows.map(({ limitWindowSeconds: seconds, remainingPercent: percent }, index) =>
            <div className="ag-line" key={index}>
                <span>{seconds >= 86400 ? t('accountUsage.windowDays', { count: Math.round(seconds / 86400) })
                    : t('accountUsage.windowHours', { count: Math.max(1, Math.round(seconds / 3600)) })}</span>
                <span>{t('accountUsage.remainingPercent', { percent })}</span>
            </div>)}
        {chat.credits && <div className="ag-line"><span>{t('accountUsage.extraCredits')}</span>
            {chat.credits.unlimited ? t('accountUsage.unlimited') : t('accountUsage.creditsRemaining', { balance: chat.credits.balance ?? '0' })}
        </div>}
    </>;
}

export function Accounts({ workspace, onSaved }: Connected & { onSaved: () => void }) {
    const { t } = useTranslation();
    const secure = workspace.address.startsWith('https://');
    const [edit, setEdit] = useState<'chatgpt' | 'deepseek'>();
    const [message, notify] = useState('');
    const readUsage = async (force = false) => {
        const data = await request<AccountUsageSnapshot>(workspace, usagePath + (force ? '&refresh=1' : ''));
        if ((data.chatgpt && (!Array.isArray(data.chatgpt.windows) || (data.chatgpt.planType && typeof data.chatgpt.planType !== 'string')))
            || (data.deepseek && !Array.isArray(data.deepseek.balances))) throw new Error('invalid_usage');
        return data;
    };
    const { value, busy, error, refresh } = useRead(readUsage);
    const status = useRead(async () => secure ? request<Status>(workspace, credentials) : undefined);
    const reload = () => { refresh(() => readUsage(true)); status.refresh(); };
    const saved = (key: string) => {
        setEdit(undefined);
        notify(key);
        // 账号切换后，旧账号的余额和用量不能留在新账号下。
        refresh(() => readUsage(true), true);
        status.refresh(undefined, true);
        onSaved();
    };
    const chat = value?.chatgpt;
    const deep = value?.deepseek;
    const loggedIn = status.value?.chatgptConfigured ?? (chat && chat.status !== 'unconfigured');
    const configured = status.value?.deepseekConfigured ?? (deep && deep.status !== 'unconfigured');
    const blocked = !secure || !!edit || status.busy || !!status.error;
    return <>
        <Bar title={t('accountUsage.title')} busy={busy || status.busy} refresh={reload}/>
        {error && <Failure retry={reload}/>}
        {status.error && <Failure retry={status.refresh} message="modelCredentials.unavailable"/>}
        {!secure && <small>{t('modelCredentials.httpsRequired')}</small>}
        {message && <small role="status">{t('modelCredentials.' + message)}</small>}
        <div className="ag-block">
            <div className="ag-line"><strong>{t('accountUsage.chatgptTitle')}</strong>
                <button disabled={blocked} onClick={() => { setEdit('chatgpt'); notify(''); }}>
                    {t(chat?.status === 'auth_expired' ? 'modelCredentials.reauthorizeChatGpt'
                        : loggedIn ? 'modelCredentials.replaceChatGpt' : 'modelCredentials.loginChatGpt')}</button>
            </div>
            {value && <AccountRows value={value}/>}
            {edit === 'chatgpt' && <ChatLogin workspace={workspace} close={() => setEdit(undefined)} saved={() => saved('chatGptSaved')}/>}
        </div>
        <div className="ag-block">
            <div className="ag-line"><strong>{t('accountUsage.deepseekTitle')}</strong>
                <button disabled={blocked} onClick={() => { setEdit('deepseek'); notify(''); }}>
                    {t(configured ? 'modelCredentials.replaceDeepSeek' : 'modelCredentials.addDeepSeek')}</button>
            </div>
            {deep?.status === 'auth_invalid' && <small>{t('accountUsage.badgeAuthInvalid')}</small>}
            {deep?.status === 'error' && <small>{t('pageRefresh.syncFailed')}</small>}
            {deep?.status === 'ok' && <>
                {!deep.isAvailable && <small>{t('accountUsage.insufficientBalance')}</small>}
                {deep.balances.map(item => <div key={item.currency} className="ag-line">
                    <span>{t('modelCredentials.currencyBalance', { currency: item.currency })}</span>{item.totalBalance}
                </div>)}
            </>}
            {edit === 'deepseek' && <DeepSeek workspace={workspace} close={() => setEdit(undefined)} saved={() => saved('deepSeekSaved')}/>}
        </div>
    </>;
}
