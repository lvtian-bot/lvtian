import { useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';

import { fsService, isValidRecordingTitle, type LocalRecording } from '../services/FileSystemService';
import { forgetRecordingDuration } from '../services/recordingDuration';
import { deleteRecordingFromApp } from '../services/recordingWebDav';

const failureKeys = {
    delete: 'recordings.deleteFailed',
    export: 'recordings.exportFailed',
    rename: 'recordings.renameFailed',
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
            Alert.alert(t(failureKeys[kind]));
            return false;
        } finally {
            busy.current = false;
            setOperation(null);
        }
    };

    const rename = async (recording: LocalRecording, title: string) => {
        if (busy.current) return false;
        const name = title.trim();
        if (!isValidRecordingTitle(name)) {
            Alert.alert(t('recordings.invalidTitle'));
            return false;
        }
        return run('rename', () => fsService.renameRecording(recording, name));
    };

    const exportOriginal = (recording: LocalRecording) => run('export', async () => {
        if ((await fsService.exportRecording(recording)).status === 'saved') {
            Alert.alert(t('recordings.exported'));
        }
    });

    const confirmDelete = (recording: LocalRecording, onDeleted: () => void) => {
        if (busy.current) return;
        Alert.alert(t('recordings.confirmDelete'), t('recordings.confirmDeleteMessage', { title: recording.title }), [
            { text: t('common.cancel'), style: 'cancel' },
            {
                text: t('common.delete'),
                style: 'destructive',
                onPress: async () => {
                    const deleted = await run('delete', async () => {
                        await deleteRecordingFromApp(recording);
                        await forgetRecordingDuration(recording.id).catch(() => undefined);
                    });
                    if (deleted) onDeleted();
                },
            },
        ]);
    };

    return { operation, isBusy: () => busy.current, rename, exportOriginal, confirmDelete };
}
