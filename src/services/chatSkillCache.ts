import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AgentSkill } from '../types/assistantProtocol';
import { stableHash } from '../utils/identityHash';

const MAX_CACHE_CHARS = 256 * 1024;
const cacheKey = (url: string, keyFingerprint: string) =>
    `lvtian-chat-skills-v1:${stableHash(JSON.stringify([url, keyFingerprint]))}`;

// Project both network and cached data onto the two fields displayed by the menu.
export function parseChatSkills(value: unknown): AgentSkill[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const skills: AgentSkill[] = [];
    for (const item of value as unknown[]) {
        if (!item || typeof item !== 'object') return undefined;
        const { name, description } = item as Partial<AgentSkill>;
        if (typeof name !== 'string' || !name
            || (description != null && typeof description !== 'string')) return undefined;
        skills.push({ name, description: description ?? '' });
    }
    return skills;
}

let writes = Promise.resolve();

export async function readChatSkills(url: string, keyFingerprint: string): Promise<AgentSkill[] | undefined> {
    try {
        await writes;
        const raw = await AsyncStorage.getItem(cacheKey(url, keyFingerprint));
        if (raw && raw.length <= MAX_CACHE_CHARS) return parseChatSkills(JSON.parse(raw));
    } catch { /* A missing or damaged snapshot never blocks a fresh catalog. */ }
    return undefined;
}

export function cacheChatSkills(url: string, keyFingerprint: string, skills: AgentSkill[]): void {
    const key = cacheKey(url, keyFingerprint);
    writes = writes.then(async () => {
        const raw = JSON.stringify(skills.map(({ name, description }) => ({ name, description })));
        if (!skills.length || raw.length > MAX_CACHE_CHARS) await AsyncStorage.removeItem(key);
        else await AsyncStorage.setItem(key, raw);
    }).catch(() => { /* The menu can still use the in-memory catalog. */ });
}
