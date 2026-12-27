import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useMemo, useRef, type ComponentProps } from 'react';
import {
    ScrollView,
    StyleSheet,
    Text,
    View,
    Alert,
    Platform,
    TouchableOpacity,
} from 'react-native';
import * as Linking from 'expo-linking';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as Clipboard from 'expo-clipboard';
import { AndroidUpdateDialog } from '../components/settings/AndroidUpdateDialog';
import { nativeApplicationVersion } from 'expo-application';
import Constants from 'expo-constants';
import Icon from '@expo/vector-icons/MaterialCommunityIcons';

import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';
import { SettingsToast, useSettingsFont, useSettingsToast } from '../components/settings';
import { auxFontSizes } from '../utils/fontSize';
import { RootStackParamList } from '../types/navigation';
import { exportDiagnosticLogToFile } from '../services/diagnosticLog';
import {
    HELP_DOC_URL,
    PRIVACY_POLICY_URL,
    CONTACT_EMAIL,
    OFFICIAL_ACCOUNT_NAME,
} from '../config';

const openLink = async (url: string, loadError: string) => {
    // HTTPS 链接直接 openURL：Android 11+ 上 canOpenURL 需要额外声明 queries，
    // 直接调用并捕获失败更可靠
    try {
        await Linking.openURL(url);
    } catch {
        Alert.alert(loadError, url);
    }
};

type AboutScreenNavigationProp = NativeStackNavigationProp<RootStackParamList>;

export const AboutScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const font = useSettingsFont();
    const navigation = useNavigation<AboutScreenNavigationProp>();
    const exportingLog = useRef(false);
    const { toast, showToast } = useSettingsToast();

    const appVersion = useMemo(() => {
        if (Platform.OS === 'android' && nativeApplicationVersion) return nativeApplicationVersion;
        return Constants.expoConfig?.version || '1.0.0';
    }, []);

    const handleExportDiagnosticLog = async () => {
        if (exportingLog.current) return;
        exportingLog.current = true;
        try {
            const result = await exportDiagnosticLogToFile();
            if (result.status === 'saved') {
                showToast(t('about.diagnostics.exportSuccessDetail', { fileName: result.fileName }));
            } else if (result.status === 'error') {
                const message = result.code === 'DOWNLOADS_FOLDER_RESTRICTED'
                    ? t('about.diagnostics.downloadsFolderRestricted')
                    : t('about.diagnostics.exportFailed');
                Alert.alert(t('about.diagnostics.exportFailedTitle'), message);
            }
        } catch {
            Alert.alert(t('about.diagnostics.exportFailedTitle'), t('about.diagnostics.exportFailed'));
        } finally {
            exportingLog.current = false;
        }
    };

    const handleCopyOfficialAccount = async () => {
        await Clipboard.setStringAsync(OFFICIAL_ACCOUNT_NAME);
        Alert.alert(
            t('about.officialAccount.copied_title'),
            t('about.officialAccount.copied_message'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('common.confirm'),
                    onPress: async () => {
                        try {
                            await Linking.openURL('weixin://');
                        } catch (_e) {
                            // ignore: 未安装微信时不做处理
                        }
                    },
                },
            ]
        );
    };

    const handleCopyEmail = async () => {
        await Clipboard.setStringAsync(CONTACT_EMAIL);
        Alert.alert(
            t('about.contact.email_copied_title'),
            t('about.contact.email_copied_message'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('about.contact.cta'),
                    onPress: async () => {
                        try {
                            await Linking.openURL(`mailto:${CONTACT_EMAIL}`);
                        } catch (_err) {
                            Alert.alert(
                                t('about.contact.email_error.title'),
                                t('about.contact.email_error.message')
                            );
                        }
                    },
                },
            ]
        );
    };

    const renderRow = (
        icon: ComponentProps<typeof Icon>['name'],
        label: string,
        onPress?: () => void,
        right?: React.ReactNode
    ) => (
        <TouchableOpacity
            style={styles.row}
            onPress={onPress}
            activeOpacity={onPress ? 0.7 : 1}
            disabled={!onPress}
        >
            <View style={styles.rowLeft}>
                <Icon name={icon} size={22} color={colors.textSecondary} style={styles.rowIcon} />
                <Text style={[styles.rowLabel, { fontSize: font.chatBody }]}>{label}</Text>
            </View>
            {right ?? (onPress ? (
                <Icon name="chevron-right" size={20} color={colors.textSecondary} />
            ) : null)}
        </TouchableOpacity>
    );

    const separator = <View style={styles.separator} />;

    return (
        <View style={styles.root}>
            <ScrollView style={styles.container}>
                {/* 使用帮助、隐私政策、权限说明 */}
                <View style={styles.group}>
                    {renderRow('help-circle-outline', t('about.help.title'), () =>
                        openLink(HELP_DOC_URL, t('about.linkError'))
                    )}
                    {separator}
                    {renderRow('shield-lock-outline', t('about.privacy.title'), () =>
                        openLink(PRIVACY_POLICY_URL, t('about.linkError'))
                    )}
                    {separator}
                    {renderRow('security', t('about.permissions.title'), () =>
                        navigation.navigate('PermissionInfo')
                    )}
                </View>

                {/* 开发者信息 */}
                <View style={styles.group}>
                    {renderRow(
                        'wechat',
                        t('about.developer.officialAccount'),
                        handleCopyOfficialAccount,
                        <View style={styles.valueWithIcon}>
                            <Text style={styles.rowValue}>{OFFICIAL_ACCOUNT_NAME}</Text>
                            <Icon name="content-copy" size={18} color={colors.textSecondary} />
                        </View>
                    )}
                    {separator}
                    {renderRow(
                        'email-outline',
                        t('about.contact.title'),
                        handleCopyEmail,
                        <View style={styles.valueWithIcon}>
                            <Text style={styles.rowValue} numberOfLines={1}>{CONTACT_EMAIL}</Text>
                            <Icon name="content-copy" size={18} color={colors.textSecondary} />
                        </View>
                    )}
                </View>

                {/* 应用信息 */}
                <View style={styles.group}>
                    {renderRow(
                        'information-outline',
                        t('about.appName'),
                        undefined,
                        <Text style={styles.rowValue}>v{appVersion}</Text>
                    )}
                    {separator}
                    {Platform.OS === 'android' && (
                        <>
                            <AndroidUpdateDialog renderEntry={(title, open) => renderRow('update', title, open)} />
                            {separator}
                        </>
                    )}
                    {renderRow(
                        'folder-download-outline',
                        t('about.diagnostics.export'),
                        handleExportDiagnosticLog
                    )}
                </View>
            </ScrollView>
            <SettingsToast message={toast} />
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    root: {
        flex: 1,
        backgroundColor: colors.background,
    },
    container: {
        flex: 1,
        backgroundColor: colors.background,
        paddingTop: theme.spacing.m,
        ...pageCardStyles(colors).pageInset,
    },
    group: {
        ...pageCardStyles(colors).surface,
        marginBottom: theme.spacing.m,
        overflow: 'hidden',
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 12,
        ...pageCardStyles(colors).contentInset,
        minHeight: 52,
    },
    rowLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
    },
    rowIcon: {
        marginRight: theme.spacing.m,
        width: 24,
        textAlign: 'center',
    },
    rowLabel: {
        color: colors.text,
    },
    rowValue: {
        fontSize: auxFontSizes.secondary,
        color: colors.textSecondary,
        marginRight: 4,
    },
    valueWithIcon: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    separator: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginLeft: pageCardStyles(colors).contentInset.paddingHorizontal + 24 + theme.spacing.m,
    },
}));
