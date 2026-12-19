import { useAssistantStore } from '../store/useAssistantStore';
import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { displayKey } from './displayCache';

export type Destination = AssistantHttpConnection & { scope: string };
type Identity = Pick<ReturnType<typeof useAssistantStore.getState>, 'serverUrl' | 'deviceKeyFingerprint'>;

export function recordingScope(state: Identity) {
    return state.serverUrl && state.deviceKeyFingerprint
        ? displayKey('recording-server', state.serverUrl, state.deviceKeyFingerprint) : '';
}

export function recordingServer(): Destination | undefined {
    const state = useAssistantStore.getState();
    const scope = recordingScope(state);
    if (scope) return { serverUrl: state.serverUrl, keyFingerprint: state.deviceKeyFingerprint, scope };
}

export function requireCurrent(target?: Destination): asserts target is Destination {
    if (!target || target.scope !== recordingServer()?.scope) throw new Error('recording_target_changed');
}

export async function recordingRequest<T>(target: Destination, route: string, decode: (value: unknown) => T,
    payload?: object, signal?: AbortSignal) {
    requireCurrent(target);
    const result = await requestAssistantJson(target, {
        path: '/api/recordings/' + route, method: payload ? 'POST' : 'GET', timeoutMs: route === 'chunk' ? 60_000 : 30_000,
        allowHttp: route !== 'settings', payload, decode, signal,
    });
    requireCurrent(target);
    return result;
}
