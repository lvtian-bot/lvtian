import { Alert } from 'react-native';
import type { TFunction } from 'i18next';
import { downloadOnlineFile, type OnlineFileItem } from '../services/onlineFiles';

export function showChatFileError(t: TFunction, error: unknown, fallback: 'browser.error.default' | 'browser.error.DOWNLOAD_FAILED' = 'browser.error.default') {
    const code = (error as { code?: string } | null)?.code;
    Alert.alert(t('common.error'), code ? t(`browser.error.${code}`, { defaultValue: t(fallback) }) : t(fallback));
}

export function confirmChatFileDownload(t: TFunction, file: Pick<OnlineFileItem, 'name' | 'path'>,
    mode: 'oversized' | 'unsupported', isCurrent: () => boolean, onFinished?: () => void) {
    const download = async () => {
        try {
            if (!isCurrent()) return;
            const result = await downloadOnlineFile('server', file);
            if (result.status === 'saved' && isCurrent()) {
                Alert.alert(t('common.tip'), t(result.location === 'downloads' ? 'browser.savedToDownloads' : 'browser.savedToSelectedFolder'));
            }
        } catch (error: unknown) {
            if (isCurrent()) showChatFileError(t, error, 'browser.error.DOWNLOAD_FAILED');
        } finally {
            onFinished?.();
        }
    };
    Alert.alert(file.name, t(mode === 'oversized' ? 'browser.oversizedPreviewPrompt' : 'browser.unsupportedPreviewPrompt'), [
        { text: t('common.cancel'), style: 'cancel', onPress: onFinished },
        { text: t('common.download'), onPress: download },
    ]);
}
