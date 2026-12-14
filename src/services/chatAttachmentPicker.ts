import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import type { ChatAttachment } from '../types/assistantProtocol';
import { ATTACHMENT_FILE_SIZE_LIMIT } from '../utils/attachmentBudget';
import { fsService } from './FileSystemService';

export type ChatAttachmentIssue = 'tooLarge' | 'pickImage' | 'pickDocument' | 'readDocument';
type ReportIssue = (issue: ChatAttachmentIssue) => void;

/** 按选择顺序收集，单张已知超限时跳过该张，读取失败时整次放弃。 */
export async function pickChatImages(report: ReportIssue): Promise<ChatAttachment[]> {
    try {
        const result = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            allowsMultipleSelection: true,
            selectionLimit: 9,
            orderedSelection: true,
            quality: 0.7,
            base64: true,
        });
        if (result.canceled || !result.assets?.length) return [];

        const attachments: ChatAttachment[] = [];
        for (const [index, asset] of result.assets.entries()) {
            let data = asset.base64 || undefined;
            let size = asset.fileSize ?? (data ? Math.round(data.length * 3 / 4) : 0);
            if (size > ATTACHMENT_FILE_SIZE_LIMIT) {
                report('tooLarge');
                continue;
            }
            const name = asset.fileName || `image_${Date.now()}_${index}.jpg`;
            // 选择器的内联数据为 JPEG。只有 URI 时读取原文件，保留其类型并按实际内容计算总大小。
            const mimeType = data ? 'image/jpeg' : (asset.mimeType || 'image/jpeg');
            if (!data) {
                const file = await fsService.readAttachment(asset.uri, ATTACHMENT_FILE_SIZE_LIMIT, mimeType, name);
                if (!file.data) throw new Error('ATTACHMENT_DATA_MISSING');
                data = file.data;
                size = file.size;
            }
            attachments.push({ type: 'image', name, mimeType, size, uri: asset.uri, data });
        }
        return attachments;
    } catch (error: unknown) {
        report(error instanceof Error && error.message === 'ATTACHMENT_TOO_LARGE' ? 'tooLarge' : 'pickImage');
        return [];
    }
}

export async function pickChatDocument(report: ReportIssue): Promise<ChatAttachment[]> {
    let result: DocumentPicker.DocumentPickerResult;
    try {
        result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    } catch {
        report('pickDocument');
        return [];
    }
    if (result.canceled || !result.assets?.length) return [];

    const asset = result.assets[0];
    const name = asset.name || `file_${Date.now()}`;
    const { uri, mimeType } = asset;
    try {
        const { size, content, data } = await fsService.readAttachment(uri, ATTACHMENT_FILE_SIZE_LIMIT, mimeType, name);
        return [{ type: 'file', name, mimeType, size, uri, content, data }];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        report(message === 'ATTACHMENT_TOO_LARGE' ? 'tooLarge' : 'readDocument');
        return [];
    }
}
