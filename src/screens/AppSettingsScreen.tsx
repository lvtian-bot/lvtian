import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { useTranslation } from 'react-i18next';
import { chatNotificationsAvailable, setChatNotificationPermission } from '../services/chatNotifications';
import { pageCardStyles } from '../components/pageCardStyles';
import { useSettingsStore, chatAvatarSizes, type AppLanguagePreference, type FontSizePreference } from '../store/useSettingsStore';
import { markdownHeadings } from '../utils/markdownTypography';
import { getFontSizeMetrics } from '../utils/fontSize';
import {
    SettingsChoice,
    SettingsGroup,
    SettingsGroupLabel,
    SettingsRow,
    SettingsSheet,
} from '../components/settings';

const appLanguageOptions: AppLanguagePreference[] = ['system', 'zh', 'en'];

export const AppSettingsScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const {
        chatAvatarSize, setChatAvatarSize, fontSize, setFontSize, themeMode, setThemeMode,
        appLanguage, setAppLanguage,
        chatNotificationsEnabled, chatNotificationPreview, setChatNotificationPreview,
    } = useSettingsStore();

    const [openSheet, setOpenSheet] = useState<'language' | 'font' | 'theme' | 'avatar' | null>(null);
    const [notificationBusy, setNotificationBusy] = useState(false);

    async function changeNotifications(enabled: boolean): Promise<void> {
        setNotificationBusy(true);
        try {
            await setChatNotificationPermission(enabled);
        } catch {
            // 无法打开系统权限设置时保留原有开关状态。
        } finally {
            setNotificationBusy(false);
        }
    }

    const themes = ['system', 'light', 'dark'] as const;
    const metrics = getFontSizeMetrics(fontSize);

    const fontOptions: Array<{ key: FontSizePreference; title: string }> = [
        {
            key: 'small',
            title: t('settings.fontSizesShort.small', '小'),
        },
        {
            key: 'standard',
            title: t('settings.fontSizesShort.standard', '默认'),
        },
        {
            key: 'large',
            title: t('settings.fontSizesShort.large', '大'),
        },
    ];

    return (
        <View style={styles.container}>
            <ScrollView contentContainerStyle={styles.content}>
                <View style={styles.section}>
                    <SettingsGroupLabel plain>{t('settings.readingGroup', '阅读与显示')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow
                            icon="translate"
                            title={t('settings.appLanguage')}
                            value={t(`settings.appLanguages.${appLanguage}`)}
                            onPress={() => setOpenSheet('language')}
                        />
                        <SettingsRow
                            icon="format-size"
                            title={t('settings.fontSize', '字体大小')}
                            value={t(`settings.fontSizesShort.${fontSize}`)}
                            onPress={() => setOpenSheet('font')}
                        />
                        <SettingsRow
                            icon="palette"
                            title={t('settings.appearance')}
                            value={t(`settings.themes.${themeMode}`)}
                            onPress={() => setOpenSheet('theme')}
                        />
                        <SettingsRow
                            icon="account-circle-outline"
                            title={t('settings.chatAvatarSize')}
                            value={t('settings.dpSize', { size: chatAvatarSize })}
                            onPress={() => setOpenSheet('avatar')}
                            last
                        />
                    </SettingsGroup>
                </View>

                {chatNotificationsAvailable && (
                    <View style={styles.section}>
                        <SettingsGroupLabel plain>{t('chatNotifications.settings')}</SettingsGroupLabel>
                        <SettingsGroup>
                            <SettingsRow
                                title={t('chatNotifications.enabled')}
                                icon="bell-outline"
                                toggle={{ value: chatNotificationsEnabled, onChange: changeNotifications }}
                                busy={notificationBusy}
                            />
                            <SettingsRow
                                title={t('chatNotifications.preview')}
                                icon="message-text-outline"
                                toggle={{ value: chatNotificationPreview, onChange: setChatNotificationPreview }}
                                last
                            />
                        </SettingsGroup>
                    </View>
                )}
            </ScrollView>

            <SettingsSheet visible={openSheet === 'language'} title={t('settings.appLanguage')} onClose={() => setOpenSheet(null)}>
                <View style={styles.choices}>
                    {appLanguageOptions.map(language => (
                        <SettingsChoice
                            key={language}
                            title={t(`settings.appLanguages.${language}`)}
                            selected={language === appLanguage}
                            onPress={() => {
                                setOpenSheet(null);
                                setAppLanguage(language);
                            }}
                        />
                    ))}
                </View>
            </SettingsSheet>
            <SettingsSheet visible={openSheet === 'avatar'} title={t('settings.chatAvatarSize')} onClose={() => setOpenSheet(null)}>
                <View style={styles.choices}>
                    {chatAvatarSizes.map(size => (
                        <SettingsChoice key={size} title={t('settings.dpSize', { size })} selected={size === chatAvatarSize}
                            onPress={() => {
                                setChatAvatarSize(size);
                                setOpenSheet(null);
                            }} />
                    ))}
                </View>
            </SettingsSheet>
            <SettingsSheet
                visible={openSheet === 'font'}
                title={t('settings.fontSize', '字体大小')}
                onClose={() => setOpenSheet(null)}
            >
                <View style={styles.choices}>
                    {fontOptions.map((opt) => (
                        <SettingsChoice
                            key={opt.key}
                            title={opt.title}
                            selected={fontSize === opt.key}
                            onPress={() => setFontSize(opt.key)}
                        />
                    ))}
                </View>
                <View style={styles.preview}>
                    <View style={styles.previewDoc}>
                        <Text style={[styles.previewHeading, { fontSize: markdownHeadings(metrics.chatBody, colors).h2.fontSize }]}>
                            {t('settings.previewHeading', '预览示例文档')}
                        </Text>
                        <Text
                            style={[
                                styles.previewBody,
                                {
                                    fontSize: metrics.chatBody,
                                    lineHeight: metrics.chatLineHeight,
                                },
                            ]}
                        >
                            {t('settings.previewBody', '绿天 AI 代理已为您连接。调整字体大小将实时应用于 AI 聊天对话、闪念时间线及 Markdown 笔记预览中。')}
                        </Text>
                    </View>
                </View>
            </SettingsSheet>

            <SettingsSheet
                visible={openSheet === 'theme'}
                title={t('settings.appearance')}
                onClose={() => setOpenSheet(null)}
            >
                <View style={styles.choices}>
                    {themes.map((item) => (
                        <SettingsChoice
                            key={item}
                            title={t(`settings.themes.${item}`)}
                            selected={themeMode === item}
                            onPress={() => setThemeMode(item)}
                        />
                    ))}
                </View>
            </SettingsSheet>
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
    },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    choices: {
        paddingHorizontal: 12,
        paddingBottom: 8,
    },
    preview: {
        marginHorizontal: 20,
        marginBottom: 8,
        backgroundColor: colors.inputBg,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        padding: 12,
    },
    previewDoc: {
        backgroundColor: colors.surface,
        borderRadius: 8,
        paddingHorizontal: 13,
        paddingVertical: 11,
    },
    previewHeading: {
        fontWeight: '700',
        color: colors.text,
        marginBottom: 6,
    },
    previewBody: {
        color: colors.text,
    },
}));
