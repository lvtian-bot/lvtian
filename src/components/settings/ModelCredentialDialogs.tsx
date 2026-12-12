import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Linking from 'expo-linking';
import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import type { useModelCredentials } from '../../hooks/useModelCredentials';
import { theme } from '../../utils/theme';
import { auxFontSizes } from '../../utils/fontSize';
import { SettingsFieldInput } from './SettingsFieldInput';
import { SettingsPrimaryButton } from './SettingsPrimaryButton';
import { SettingsSheet } from './SettingsSheet';

interface CredentialDialogsProps {
    controls: ReturnType<typeof useModelCredentials>;
    chatGptConfigured: boolean;
    deepSeekConfigured: boolean;
}

export function ModelCredentialDialogs({ controls, chatGptConfigured, deepSeekConfigured }: CredentialDialogsProps) {
    const { t } = useTranslation();
    const [key, setKey] = useState('');
    const [actionHint, setActionHint] = useState<'copied' | 'browserFailed' | 'copyFailed'>();
    const { attempt, busy, failure, pending } = controls;

    const error = failure ? <Text style={styles.error} accessibilityLiveRegion="polite">{t('modelCredentials.' + failure)}</Text> : null;

    if (controls.dialog === 'deepseek') {
        return (
            <SettingsSheet
                visible
                title={t(deepSeekConfigured ? 'modelCredentials.replaceDeepSeek' : 'modelCredentials.addDeepSeek')}
                onClose={() => { controls.close(); }}
                dismissable={!busy}
                footer={
                    <SettingsPrimaryButton
                        label={t('modelCredentials.verifyAndSave')}
                        loading={busy}
                        disabled={!key.trim()}
                        onPress={() => { controls.saveDeepSeek(key); }}
                    />
                }
            >
                <SettingsFieldInput
                    label={t('modelCredentials.apiKey')}
                    value={key}
                    onChangeText={setKey}
                    placeholder={t('modelCredentials.keyPlaceholder')}
                    hint={t('modelCredentials.keyHint')}
                    secure
                    allowReveal={false}
                    editable={!busy}
                />
                {error}
                <Pressable disabled={busy} style={styles.action} onPress={() => { controls.close(); }}>
                    <Text style={styles.actionText}>{t('common.cancel')}</Text>
                </Pressable>
            </SettingsSheet>
        );
    }

    if (controls.dialog !== 'chatgpt') return null;
    const manageLabel = t(chatGptConfigured ? 'modelCredentials.replaceChatGpt' : 'modelCredentials.loginChatGpt');

    return (
        <SettingsSheet
            visible
            placement="bottom"
            title={t('modelCredentials.chatGptAccount')}
            onClose={() => { controls.close(); }}
            dismissable={!busy}
        >
            {attempt?.status === 'waiting' ? (
                <>
                    <Text style={styles.note}>{t('modelCredentials.deviceHint')}</Text>
                    <View style={styles.codeRow}>
                        <View>
                            <Text style={styles.note}>{t('modelCredentials.deviceCode')}</Text>
                            <Text selectable style={styles.code}>{attempt.code}</Text>
                        </View>
                        <Pressable style={styles.action} onPress={() => {
                            Clipboard.setStringAsync(attempt.code)
                                .then(ok => setActionHint(ok ? 'copied' : 'copyFailed'))
                                .catch(() => setActionHint('copyFailed'));
                        }}>
                            <Text style={styles.actionText}>{t('modelCredentials.copy')}</Text>
                        </Pressable>
                    </View>
                    <SettingsPrimaryButton label={t('modelCredentials.openChatGpt')} disabled={busy} onPress={() => {
                        setActionHint(undefined);
                        Linking.openURL(attempt.url).catch(() => setActionHint('browserFailed'));
                    }} />
                </>
            ) : (
                <>
                    <Text style={styles.note}>{t(pending ? 'modelCredentials.startingAuth'
                        : chatGptConfigured ? 'modelCredentials.replaceHint' : 'modelCredentials.loginHint')}</Text>
                    <SettingsPrimaryButton
                        label={manageLabel}
                        loading={busy || pending}
                        onPress={() => { setActionHint(undefined); controls.startChatGpt(); }}
                    />
                </>
            )}
            {actionHint ? <Text style={styles.note} accessibilityLiveRegion="polite">{t('modelCredentials.' + actionHint)}</Text> : null}
            {error}
            <Pressable disabled={busy} style={styles.action} onPress={() => { controls.close(); }}>
                <Text style={styles.actionText}>{t('common.cancel')}</Text>
            </Pressable>
        </SettingsSheet>
    );
}

const styles = StyleSheet.create({
    note: { color: theme.colors.textSecondary, fontSize: auxFontSizes.secondary, marginTop: 6 },
    error: { color: theme.colors.error, fontSize: auxFontSizes.secondary, marginTop: 8 },
    codeRow: {
        marginTop: 10,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 9,
        backgroundColor: theme.colors.background,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
    },
    code: { color: theme.colors.text, fontWeight: '600', paddingBottom: 6 },
    action: { paddingHorizontal: 10, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
    actionText: { color: theme.colors.black, fontWeight: '500' },
});
