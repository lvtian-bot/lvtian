import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CONTACT_EMAIL, HELP_DOC_URL, OFFICIAL_ACCOUNT_NAME, PRIVACY_POLICY_URL } from '../../src/config';
import avatar from '../../assets/icon.png';
import { changePrefs, usePreferences, type Preferences } from './preferences';
import { UpdateSettings } from './UpdateSettings';
import Icon from './MaterialCommunityIcons';
import './preferences.css';

const labels = {
    zh: {
        change: '从电脑选择图片', files: '读取你选中的头像和附件，保存文件时由你选择位置。',
        notifications: '开启消息通知后，通过 Windows 通知提醒新消息。可单独关闭消息预览。',
        diagnostics: '仅包含应用版本、运行环境、服务连接状态及导出时间。', export: '导出诊断信息',
    },
    en: {
        change: 'Choose an image', files: 'Read the avatar and attachments you select. You choose where to save files.',
        notifications: 'Get Windows notifications for new messages. You can turn off message previews separately.',
        diagnostics: 'Includes only app version, runtime environment, connection status and export time.', export: 'Export diagnostics',
    },
};

async function thumbnail(file: File) {
    if (!/^image\/(?:jpeg|png|webp|gif)$/i.test(file.type)) throw new Error('invalid_image');
    const source = await createImageBitmap(file);
    try {
        const side = Math.min(source.width, source.height);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = Math.min(side, 192);
        const context = canvas.getContext('2d');
        if (!context || !side) throw new Error('invalid_image');
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, (source.width - side) / 2, (source.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/webp', 0.88);
    } finally { source.close(); }
}

function Label({ icon, title }: { icon: React.ComponentProps<typeof Icon>['name']; title: string }) {
    return <span className="pref-label"><Icon name={icon} size={20}/>{title}</span>;
}

export function AppSettings() {
    const prefs = usePreferences();
    const { t, i18n } = useTranslation();
    const text = i18n.language.startsWith('zh') ? labels.zh : labels.en;
    const [name, setName] = useState(prefs.name);
    const [error, fail] = useState('');
    const [loading, setLoading] = useState(false);
    const picker = useRef<HTMLInputElement>(null);
    const save = (patch: Partial<Preferences>) => {
        try {
            changePrefs(patch);
            fail('');
            return true;
        } catch {
            fail('settings.failure');
            return false;
        }
    };
    const pick = async (file: File) => {
        setLoading(true);
        try { save({ avatar: await thumbnail(file) }); }
        catch { fail('me.avatar.pickFailed'); }
        finally { setLoading(false); }
    };
    return <div className="pref-page">
        <h3>{t('me.avatar.title')}</h3>
        <div className="pref-group">
            <div className="pref-line">
                <img width={52} height={52} src={prefs.avatar || avatar} alt=""/>
                <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
                    onChange={event => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file) pick(file);
                    }}/>
                <button disabled={loading} onClick={() => picker.current?.click()}>{text.change}</button>
                {prefs.avatar && <button disabled={loading} onClick={() => save({ avatar: '' })}>{t('me.avatar.clear')}</button>}
            </div>
            <form className="pref-line" onSubmit={event => {
                event.preventDefault();
                if (save({ name: name.trim() })) setName(name.trim());
            }}>
                <label htmlFor="assistant-name"><Label icon="account-edit-outline" title={t('common.rename')}/></label>
                <input type="text" id="assistant-name" placeholder={t('about.appName')} value={name}
                    onChange={event => setName(event.target.value)}/>
                <button type="submit" disabled={name === prefs.name}>{t('common.save')}</button>
            </form>
        </div>
        <h3>{t('settings.readingGroup')}</h3>
        <div className="pref-group">
            <label className="pref-line"><Label icon="translate" title={t('settings.appLanguage')}/>
                <select value={prefs.language} onChange={event => save({ language: event.target.value as Preferences['language'] })}>
                    {['system', 'zh', 'en'].map(key => <option key={key} value={key}>{t('settings.appLanguages.' + key)}</option>)}
                </select>
            </label>
            <label className="pref-line"><Label icon="format-size" title={t('settings.fontSize')}/>
                <select value={prefs.size} onChange={event => save({ size: event.target.value as Preferences['size'] })}>
                    {['small', 'standard', 'large'].map(key => <option key={key} value={key}>{t('settings.fontSizes.' + key)}</option>)}
                </select>
            </label>
            <label className="pref-line"><Label icon="palette" title={t('settings.appearance')}/>
                <select value={prefs.theme} onChange={event => save({ theme: event.target.value as Preferences['theme'] })}>
                    {['system', 'light', 'dark'].map(key => <option key={key} value={key}>{t('settings.themes.' + key)}</option>)}
                </select>
            </label>
            <label className="pref-line"><Label icon="account-circle-outline" title={t('settings.chatAvatarSize')}/>
                <select value={prefs.avatarSize} onChange={event => save({ avatarSize: Number(event.target.value) })}>
                    {[50, 54, 60, 70].map(size => <option key={size} value={size}>{size} px</option>)}
                </select>
            </label>
        </div>
        <h3>{t('chatNotifications.settings')}</h3>
        <div className="pref-group">
            <label className="pref-line"><Label icon="bell-outline" title={t('chatNotifications.enabled')}/>
                <input role="switch" type="checkbox" checked={prefs.notifications}
                    onChange={event => save({ notifications: event.target.checked })}/>
            </label>
            <label className="pref-line"><Label icon="message-text-outline" title={t('chatNotifications.preview')}/>
                <input role="switch" type="checkbox" checked={prefs.preview} disabled={!prefs.notifications}
                    onChange={event => save({ preview: event.target.checked })}/>
            </label>
        </div>
        {error && <p role="alert">{t(error)}</p>}
    </div>;
}

export function About() {
    const { t, i18n } = useTranslation();
    const text = i18n.language.startsWith('zh') ? labels.zh : labels.en;
    const [notice, notify] = useState('');
    const [exporting, setExporting] = useState(false);
    const open = async (url: string) => notify(await window.lvtian.browse(url).catch(() => false) ? '' : 'about.linkError');
    const copy = async (value: string) => notify(await window.lvtian.copyText(value).catch(() => false)
        ? 'common.copiedToClipboard' : 'chat.copyError');
    const diagnostics = async () => {
        setExporting(true);
        try { notify(await window.lvtian.diagnostics() ? 'desktop.saved' : ''); }
        catch { notify('about.diagnostics.exportFailed'); }
        finally { setExporting(false); }
    };
    return <div className="pref-page">
        <UpdateSettings/>
        <div className="pref-group">
            <button className="pref-line" onClick={() => open(HELP_DOC_URL)}>
                <Label icon="help-circle-outline" title={t('about.help.title')}/><Icon name="open-in-new" size={18}/>
            </button>
            <button className="pref-line" onClick={() => open(PRIVACY_POLICY_URL)}>
                <Label icon="shield-lock-outline" title={t('about.privacy.title')}/><Icon name="open-in-new" size={18}/>
            </button>
            <details>
                <summary>{t('about.permissions.title')}</summary>
                <strong>{t('about.permissions.network.title')}</strong><p>{t('about.permissions.network.description')}</p>
                <strong>{t('about.permissions.files.title')}</strong><p>{text.files}</p>
                <strong>{t('about.permissions.microphone.title')}</strong><p>{t('about.permissions.microphone.description')}</p>
                <strong>{t('about.permissions.notifications.title')}</strong><p>{text.notifications}</p>
            </details>
        </div>
        <div className="pref-group">
            <button className="pref-line" onClick={() => copy(OFFICIAL_ACCOUNT_NAME)}>
                <Label icon="wechat" title={t('about.developer.officialAccount')}/>{OFFICIAL_ACCOUNT_NAME}<Icon name="content-copy" size={16}/>
            </button>
            <button className="pref-line" onClick={() => copy(CONTACT_EMAIL)}>
                <Label icon="email-outline" title={t('about.contact.title')}/>{CONTACT_EMAIL}<Icon name="content-copy" size={16}/>
            </button>
        </div>
        <div className="pref-group">
            <button className="pref-line" onClick={diagnostics} disabled={exporting}>
                <Label icon="file-export-outline" title={text.export}/>
            </button>
            <p>{text.diagnostics}</p>
        </div>
        {notice && <p role="status">{t(notice)}</p>}
    </div>;
}
