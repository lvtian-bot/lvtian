import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsGroup, SettingsRow } from '../../src/components/settings/SettingsRow';
import { SettingsPrimaryButton } from '../../src/components/settings/SettingsPrimaryButton';
import type { UpdateStatus } from './updates';

export const updateText = {
    zh: {
        version: '当前版本', check: '检查更新', checking: '正在检查更新…', latest: '已是最新版本',
        available: '发现新版本 {{version}}', download: '下载更新', downloading: '正在下载 {{progress}}%',
        install: '重启并安装', failed: '更新失败，请重试',
    },
    en: {
        version: 'Current version', check: 'Check for updates', checking: 'Checking for updates…', latest: 'Up to date',
        available: 'Version {{version}} is available', download: 'Download update', downloading: 'Downloading {{progress}}%',
        install: 'Restart and install', failed: 'Update failed. Please try again.',
    },
};

export function UpdateSettings() {
    const { t } = useTranslation();
    const [version, setVersion] = useState('');
    const [status, setStatus] = useState<UpdateStatus>({ phase: 'idle' });
    useEffect(() => {
        const api = window.lvtian;
        let active = true;
        let changed = false;
        const unsubscribe = api.onUpdate(next => {
            changed = true;
            setStatus(next);
        });
        Promise.all([api.version(), api.updateStatus()]).then(([current, initial]) => {
            if (!active) return;
            setVersion(current);
            if (!changed) setStatus(initial);
        }).catch(() => { if (active) setStatus({ phase: 'failed' }); });
        return () => { active = false; unsubscribe(); };
    }, []);
    const installing = status.phase === 'installing';
    const action = status.phase === 'available' || status.phase === 'downloading' ? 'download'
        : status.phase === 'ready' || installing ? 'install' : 'check';
    const label = status.phase === 'downloading' ? t('desktopUpdate.downloading', { progress: status.percent })
        : status.phase === 'checking' ? t('desktopUpdate.checking') : t('desktopUpdate.' + action);
    const notice = status.phase === 'available' ? t('desktopUpdate.available', { version: status.version })
        : status.phase === 'failed' || status.phase === 'latest' ? t('desktopUpdate.' + status.phase) : '';
    return <>
        <SettingsGroup>
            <SettingsRow icon="information-outline" title={t('desktopUpdate.version')} value={version}/>
            <SettingsPrimaryButton appearance="row" icon="update" label={label}
                loading={installing || status.phase === 'checking' || status.phase === 'downloading'}
                onPress={() => window.lvtian.update(action)}/>
        </SettingsGroup>
        {notice && <p role="status">{notice}</p>}
    </>;
}
