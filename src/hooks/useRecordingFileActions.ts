import { useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';

import { fsService, UserStorageError, type LocalRecording } from '../services/FileSystemService';
import { forgetRecordingDuration } from '../services/recordingDuration';
import { deleteLocalRecording, deleteRecordingFromApp, hasRecordingCopy } from '../services/recordingWebDav';

const failureKeys = {
    delete: 'recordings.deleteFailed',
    export: 'recordings.exportFailed',
} as const;
type Operation = keyof typeof failureKeys;

export function useRecordingFileActions() {
    const { t } = useTranslation();
    const [operation, setOperation] = useState<Operation | null>(null);
    const busy = useRef(false);

    const run = async (kind: Operation, task: () => Promise<void>) => {
        if (busy.current) return false;
        busy.current = true;
        setOperation(kind);
        try {
            await task();
            return true;
        } catch (error) {
            console.warn(`[recording ${kind}]`, error);
            if (kind === 'export' && error instanceof UserStorageError && error.code === 'DOWNLOADS_FOLDER_RESTRICTED') {
                Alert.alert(t(failureKeys.export), t('browser.error.DOWNLOADS_FOLDER_RESTRICTED'));
            } else {
                Alert.alert(t(failureKeys[kind]));
            }
            return false;
        } finally {
            busy.current = false;
            setOperation(null);
        }
    };

    const exportOriginal = (recording: LocalRecording) => run('export', async () => {
        if ((await fsService.exportRecording(recording)).status === 'saved') {
            Alert.alert(t('recordings.exported'));
        }
    });

    const confirmDelete = async (recording: LocalRecording, onDeleted: () => void) => {
        if (busy.current) return;
        const hasCopy = await hasRecordingCopy(recording).catch(() => false);
        const remove = async (localOnly: boolean) => {
            const deleted = await run('delete', async () => {
                if (localOnly) await deleteLocalRecording(recording);
                else await deleteRecordingFromApp(recording);
                await forgetRecordingDuration(recording.id).catch(() => undefined);
            });
            if (deleted) onDeleted();
        };
        Alert.alert(t('recordings.confirmDelete'), hasCopy ? recording.title : recording.title + '\n' + t('recordings.confirmDeleteMessage'), [
            { text: t('common.cancel'), style: 'cancel' },
            {
                text: t(hasCopy ? 'recordings.deleteBoth' : 'common.delete'),
                style: 'destructive',
                onPress: () => remove(false),
            },
            ...(hasCopy ? [{ text: t('recordings.deleteLocal'), onPress: () => remove(true) }] : []),
        ]);
    };

    return { operation, exportOriginal, confirmDelete };
}
