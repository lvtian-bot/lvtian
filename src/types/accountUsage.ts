export type * from '../../shared/accountUsageProtocol';

let lastChangeStamp = 0;

export function nextAccountUsageStamp(): number {
    lastChangeStamp = Math.max(Date.now(), lastChangeStamp + 1);
    return lastChangeStamp;
}
