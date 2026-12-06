import React, { type ComponentProps } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialCommunityIcons';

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
    const font = useSettingsFont();
    return (
        <View style={styles.item}>
            <Icon name={icon} size={22} color={theme.colors.textSecondary} style={styles.icon} />
            <View style={styles.textContainer}>
                <Text style={[styles.title, { fontSize: font.chatBody }]}>{title}</Text>
                <Text style={[styles.description, { fontSize: font.chatBody }]}>{description}</Text>
            </View>
        </View>
    );
};

export const PermissionInfoScreen = () => {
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
            </View>
        </ScrollView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.background,
        paddingTop: theme.spacing.m,
        paddingHorizontal: theme.spacing.s,
    },
    group: {
        backgroundColor: theme.colors.surface,
        borderRadius: theme.radius.sm,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
        overflow: 'hidden',
    },
    item: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingVertical: theme.spacing.m,
        paddingHorizontal: theme.spacing.m,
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
        color: theme.colors.text,
        marginBottom: 4,
    },
    description: {
        color: theme.colors.textSecondary,
        lineHeight: 20,
    },
    separator: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.border,
        marginLeft: theme.spacing.m + 22 + theme.spacing.m,
    },
});
