import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { useTranslation } from 'react-i18next';
import { chatNotificationsAvailable, setChatNotificationPermission } from '../services/chatNotifications';
import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';
import { useSettingsStore, chatAvatarSizes, type AppLanguagePreference, type FontSizePreference } from '../store/useSettingsStore';
import { markdownThemes, type MarkdownThemeKey } from '../utils/markdownThemes';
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
    const { t } = useTranslation();
    const {
        chatAvatarSize, setChatAvatarSize, fontSize, setFontSize, markdownTheme, setMarkdownTheme,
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

    const themes = Object.keys(markdownThemes) as MarkdownThemeKey[];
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
                            title={t('settings.markdownStyle', 'Markdown 样式')}
                            value={t(`settings.themes.${markdownTheme}`)}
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
                        <Text style={[styles.previewHeading, { fontSize: metrics.chatHeading2 }]}>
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
                title={t('settings.markdownStyle', 'Markdown 样式')}
                onClose={() => setOpenSheet(null)}
            >
                <View style={styles.choices}>
                    {themes.map((item) => (
                        <SettingsChoice
                            key={item}
                            title={t(`settings.themes.${item}`)}
                            selected={markdownTheme === item}
                            onPress={() => setMarkdownTheme(item)}
                        />
                    ))}
                </View>
            </SettingsSheet>
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    content: { ...pageCardStyles.pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    choices: {
        paddingHorizontal: 12,
        paddingBottom: 8,
    },
    preview: {
        marginHorizontal: 20,
        marginBottom: 8,
        backgroundColor: theme.colors.inputBg,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 12,
        padding: 12,
    },
    previewDoc: {
        backgroundColor: theme.colors.surface,
        borderRadius: 8,
        paddingHorizontal: 13,
        paddingVertical: 11,
    },
    previewHeading: {
        fontWeight: '700',
        color: theme.colors.text,
        marginBottom: 6,
    },
    previewBody: {
        color: theme.colors.text,
    },
});
