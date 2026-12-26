import { useSyncExternalStore } from 'react';

const defaults = {
    name: '', avatar: '', size: 'standard' as 'standard' | 'small' | 'large', avatarSize: 54,
    language: 'system' as 'system' | 'zh' | 'en', theme: 'system' as 'system' | 'light' | 'dark',
    notifications: false, preview: false,
};
export type Preferences = typeof defaults;
const key = 'lvtian.preferences.v1';
function load(): Preferences {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem(key) || '{}') }; }
    catch { return defaults; }
}
let prefs = load();
const subscribers = new Set<() => void>();
function subscribe(fn: () => void) {
    subscribers.add(fn);
    return () => { subscribers.delete(fn); };
}
export const preferences = () => prefs;
export const usePreferences = () => useSyncExternalStore(subscribe, preferences);
export function changePrefs(patch: Partial<Preferences>) {
    const next = { ...prefs, ...patch };
    localStorage.setItem(key, JSON.stringify(next));
    prefs = next;
    subscribers.forEach(fn => fn());
}
