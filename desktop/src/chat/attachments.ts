import type { ChatAttachmentData } from '../../../shared/chatProtocol';
import { ATTACHMENT_FILE_SIZE_LIMIT, isAttachmentBudgetExceeded } from '../../../src/utils/attachmentBudget';
import { isTextPreviewName } from '../../../src/utils/filePreview';

export function imageUri(item: ChatAttachmentData) {
    return item.type === 'image' && item.data && /^image\/(?:png|webp|jpeg|gif)$/i.test(item.mimeType ?? '')
        ? 'data:' + item.mimeType + ';base64,' + item.data : undefined;
}

function asData(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reader.onabort = () => reject(new Error());
        reader.onload = () => {
            const data = typeof reader.result === 'string' ? reader.result.split(',')[1] : undefined;
            if (data) resolve(data);
            else reject(new Error());
        };
        reader.readAsDataURL(file);
    });
}

export async function withFiles(previous: ChatAttachmentData[], files: File[]) {
    const result = [...previous];
    for (const file of files) {
        const { name, size } = file;
        if (size > ATTACHMENT_FILE_SIZE_LIMIT) throw new Error('chat.attachmentTooLarge');
        const mimeType = file.type || 'application/octet-stream';
        const text = file.type.startsWith('text/') || isTextPreviewName(name)
            || /\.(?:jsx|tsx|htm|scss|bash|py|java|c|cpp|h|rs|go|sql|env|ini|conf)$/i.test(name);
        let content: string | undefined;
        if (text) {
            try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
            catch { /* 原始字节不是 UTF-8 时按二进制文件发送。 */ }
        }
        const type = /^image\/(?:png|webp|jpeg|gif)$/i.test(mimeType) ? 'image' : 'file';
        result.push({ name, size, mimeType, type, ...(content !== undefined ? { content } : { data: await asData(file) }) });
        if (isAttachmentBudgetExceeded(result)) throw new Error('desktopChat.total');
    }
    return result;
}
