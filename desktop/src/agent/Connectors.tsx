import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request } from '../client';
import { Bar, Failure, useActive, useRead, type Connected } from './common';
import { googleStatus, googleUrl, products, type Product, type GoogleStatus } from './protocol';

const endpoint = '/api/connectors/google-workspace';

export function Google({ workspace }: Connected) {
    const { t } = useTranslation();
    const active = useActive();
    const [operation, setOperation] = useState<Product>();
    const [failure, setFailure] = useState('');
    const { value, busy, error, refresh } = useRead(async () => googleStatus(await request<GoogleStatus>(workspace, endpoint)));
    const pending = products.some(product => value?.services[product] === 'authorizing');
    useEffect(() => {
        if (busy || operation) return;
        const onFocus = () => refresh();
        window.addEventListener('focus', onFocus);
        const timer = pending && !error ? setTimeout(onFocus, 3000) : undefined;
        return () => { clearTimeout(timer); window.removeEventListener('focus', onFocus); };
    }, [pending, operation, busy, error, refresh]);
    const change = async (product: Product, action: 'connect' | 'disconnect') => {
        if (!value || operation || busy || error) return;
        if (action === 'disconnect' && !window.confirm([
            t('connectors.workspace.products.' + product), value.account, t('connectors.workspace.disconnectDescription'),
        ].filter(Boolean).join('\n'))) return;
        setOperation(product);
        setFailure('');
        try {
            const path = endpoint + '/' + action + '?product=' + product;
            const response = await request<{ authorizationUrl?: string }>(workspace, path, {});
            if (!active.current) return;
            if (action === 'connect') {
                const url = response.authorizationUrl;
                if (!url || !googleUrl(url) || !await window.lvtian.browse(url)) setFailure('connectors.errors.browserFailed');
            }
        } catch (err) {
            const code = (err as { status?: number }).status;
            setFailure(code === 404 || code === 503 ? 'connectors.workspace.errors.unavailable' :
                action === 'disconnect' ? 'connectors.errors.disconnectFailed' : 'connectors.workspace.errors.connectFailed');
        } finally {
            if (active.current) { setOperation(undefined); refresh(); }
        }
    };
    return <>
        <Bar title="Google Workspace" busy={busy || !!operation} refresh={refresh}/>
        {error && <Failure message="connectors.workspace.errors.statusFailed" retry={refresh}/>}
        {value && <div className="ag-block">
            {value.account && <small>{value.account}</small>}
            {products.map(product => {
                const status = value.services[product];
                const connected = status === 'connected';
                const reauthorize = status === 'needs_reauth' || status === 'verification_unavailable';
                const disabled = busy || !!operation || !!error;
                return <div className="ag-line" key={product}>
                    <div>{t('connectors.workspace.products.' + product)}
                        <small>{t(connected ? 'connectors.workspace.authorized'
                            : 'connectors.status.' + (status === 'verification_unavailable' ? 'unknown' : status))}</small>
                    </div>
                    {!connected && <button disabled={disabled} onClick={() => change(product, 'connect')}>
                        {t(reauthorize ? 'connectors.reauthorize' : 'connectors.connect')}</button>}
                    {(connected || reauthorize) && <button className="ag-danger" disabled={disabled}
                        onClick={() => change(product, 'disconnect')}>{t('connectors.workspace.disconnect')}</button>}
                </div>;
            })}
        </div>}
        {pending && <small>{t('connectors.notes.authorizing')}</small>}
        {failure && <div role="alert">{t(failure)}</div>}
    </>;
}
