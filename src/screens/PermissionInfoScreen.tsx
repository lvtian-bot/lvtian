import { useAppColors, themedStyles } from '../utils/appearance';
import React, { type ComponentProps } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialCommunityIcons';

import { notificationSyncAvailable } from '../services/notificationSync';
import { usageAvailable } from '../services/usageSync';
import { locationAvailable } from '../services/locationSync';
import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';
import { useSettingsFont } from '../components/settings';

const permissions = [
    { key: 'network', icon: 'wifi' },
    { key: 'files', icon: 'folder-outline' },
    { key: 'microphone', icon: 'microphone-outline' },
    { key: 'notifications', icon: 'bell-outline' },
] as const;

const PermissionItem: React.FC<{
    icon: ComponentProps<typeof Icon>['name'];
    title: string;
    description: string;
}> = ({ icon, title, description }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    return (
        <View style={styles.item}>
            <Icon name={icon} size={22} color={colors.textSecondary} style={styles.icon} />
            <View style={styles.textContainer}>
                <Text style={[styles.title, { fontSize: font.chatBody }]}>{title}</Text>
                <Text style={[styles.description, { fontSize: font.chatBody }]}>{description}</Text>
            </View>
        </View>
    );
};

export const PermissionInfoScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();

    return (
        <ScrollView style={styles.container}>
            <View style={styles.group}>
                {permissions.map(({ key, icon }, index) => (
                    <React.Fragment key={key}>
                        {index > 0 && <View style={styles.separator} />}
                        <PermissionItem
                            icon={icon}
                            title={t(`about.permissions.${key}.title`)}
                            description={t(`about.permissions.${key}.description`)}
                        />
                    </React.Fragment>
                ))}
                {Platform.OS === 'android' && (
                    <>
                        <View style={styles.separator} />
                        <PermissionItem icon="package-down" title={t('about.permissions.install.title')}
                            description={t('about.permissions.install.description')} />
                    </>
                )}
                {notificationSyncAvailable && (
                    <>
                        <View style={styles.separator} />
                        <PermissionItem icon="bell-outline" title={t('phoneContext.notification')}
                            description={t('phoneContext.notificationHint')} />
                    </>
                )}
                {usageAvailable && (
                    <>
                        <View style={styles.separator} />
                        <PermissionItem icon="chart-timeline-variant" title={t('phoneContext.usage')}
                            description={t('phoneContext.usageHint')} />
                    </>
                )}
                {locationAvailable && (
                    <>
                        <View style={styles.separator} />
                        <PermissionItem icon="map-marker-outline" title={t('phoneContext.location')}
                            description={t('phoneContext.locationHint')} />
                    </>
                )}
            </View>
        </ScrollView>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
        paddingTop: theme.spacing.m,
        ...pageCardStyles(colors).pageInset,
    },
    group: {
        ...pageCardStyles(colors).surface,
        overflow: 'hidden',
    },
    item: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingVertical: theme.spacing.m,
        ...pageCardStyles(colors).contentInset,
    },
    icon: {
        marginRight: theme.spacing.m,
        marginTop: 2,
    },
    textContainer: {
        flex: 1,
    },
    title: {
        fontWeight: '500',
        color: colors.text,
        marginBottom: 4,
    },
    description: {
        color: colors.textSecondary,
        lineHeight: 20,
    },
    separator: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginLeft: pageCardStyles(colors).contentInset.paddingHorizontal + 22 + theme.spacing.m,
    },
}));
