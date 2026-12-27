import { useEffect, useState } from 'react';
import { indexQuickReplyChoices, QUICK_REPLY_ID_PREFIX } from '../../../src/services/chatQuickReplies';
import type { Chat, Dispatch } from '../chat';
import type { Workspace } from '../bridge';
import { localGet, localSet } from '../client';
import { validQueue, type Queued } from './queue';

const KEY = 'chat-outbox-v1';
// 同一窗口中切换工作区、重新挂载时，先前已提交的写操作必须先于下一次读取完成。
let writes = Promise.resolve();

export function useOutbox(state: Chat, workspace: Workspace, dispatch: Dispatch) {
    const { address, scope, outbox, loaded, synced, messages } = state;
    const [failed, setFailed] = useState(false);
    const [retry, setRetry] = useState(0);
    const [persisted, setPersisted] = useState<Queued[]>([]);
    const identified = !!scope || synced;
    useEffect(() => {
        if (loaded || !identified) return;
        let active = true;
        writes.then(() => localGet<Queued[]>(workspace, KEY)).then(items => {
            if (!active) return;
            const queue = items ?? [];
            if (!validQueue(queue)) throw new Error('invalid queue');
            setPersisted(queue);
            setFailed(false);
            dispatch({ type: 'restored', address, scope, queue });
        }).catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [address, scope, workspace, identified, loaded, retry, dispatch]);

    useEffect(() => {
        if (!loaded || persisted === outbox) return;
        let active = true;
        writes = writes.then(() => localSet(workspace, KEY, outbox)).then(() => {
            if (active) {
                setPersisted(outbox);
                setFailed(false);
            }
        }).catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [outbox, loaded, persisted, retry, workspace]);

    const head = outbox.find(item => !item.failed && item.withdrawal !== 'draft');
    const durable = !!head && persisted.includes(head);
    const duplicate = !!head && !head.attempted && !!head.quote && head.message.messageId.startsWith(QUICK_REPLY_ID_PREFIX)
        && !!indexQuickReplyChoices(messages, []).get(head.quote.id)?.accepted;

    useEffect(() => {
        if (!loaded || !synced || !head || !durable) return;
        const { message, withdrawal } = head;
        const id = message.messageId;
        if (duplicate || !head.attempted) {
            dispatch({ type: 'queueAction', id, action: duplicate ? 'remove' : 'attempt' });
            return;
        }
        const send = () => window.lvtian.send(withdrawal
            ? { type: withdrawal === 'queued' ? 'cancel_queued' : 'withdraw_unreceived', sessionId: 'main', messageId: id }
            : message, workspace);
        send();
        // 同编号补发。超时后保留原件，直到回执、明确撤销或手动重试。
        const retryTimer = setTimeout(send, 12000);
        const timeout = setTimeout(() => dispatch({ type: 'queueAction', id, action: 'failed' }), 36000);
        return () => { clearTimeout(retryTimer); clearTimeout(timeout); };
    }, [head, durable, loaded, synced, duplicate, dispatch, workspace]);
    return { ready: loaded && !failed, failed, retry: () => setRetry(value => value + 1) };
}
