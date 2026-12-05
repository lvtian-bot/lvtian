import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { AssistantHttpError, type AssistantHttpConnection } from '../services/assistantHttpClient';
import {
    modelCredentialsService,
    type ChatGptAuthorization,
    type ModelCredentialsStatus,
} from '../services/ModelCredentialsService';

type Provider = 'chatgpt' | 'deepseek';
type Failure = 'unavailable' | 'httpsRequired' | 'requestFailed' | 'invalidKey'
    | 'validationFailed' | 'busy' | 'authorizationFailed' | 'authorizationExpired';
type Result = 'chatGptSaved' | 'deepSeekSaved';

function requestFailure(error: unknown): Failure {
    if (error instanceof AssistantHttpError) {
        if (error.code === 'invalid_endpoint') return 'httpsRequired';
        if (error.status === 404 || error.status === 503) return 'unavailable';
    }
    return 'requestFailed';
}

export function useModelCredentials(
    connection: AssistantHttpConnection | undefined,
    onSaved: () => void,
) {
    const [status, setStatus] = useState<Partial<ModelCredentialsStatus>>();
    const [dialog, setDialog] = useState<Provider>();
    const [attempt, setAttempt] = useState<ChatGptAuthorization>();
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Failure>();
    const [result, setResult] = useState<Result>();
    const lifecycle = useRef<AbortController | null>(null);
    const committed = useRef<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        lifecycle.current = controller;
        return () => {
            controller.abort();
            if (lifecycle.current === controller) lifecycle.current = null;
        };
    }, []);

    useFocusEffect(useCallback(() => {
        if (!connection) return;
        const controller = new AbortController();
        modelCredentialsService.getStatus(connection, controller.signal)
            .then(value => { if (!controller.signal.aborted) setStatus(value); })
            .catch(() => undefined);
        return () => controller.abort();
    }, [connection]));

    const accept = useCallback((value: ChatGptAuthorization) => {
        if (value.status === 'authorized') {
            if (committed.current === value.id) return;
            committed.current = value.id;
            setAttempt(undefined);
            setDialog(undefined);
            setFailure(undefined);
            setStatus(current => ({ ...current, chatgptConfigured: true }));
            setResult('chatGptSaved');
            onSaved();
            return;
        }
        setAttempt(value);
        if (value.status === 'failed') setFailure('authorizationFailed');
        else if (value.status === 'expired') setFailure('authorizationExpired');
        else if (value.status !== 'cancelled') setFailure(undefined);
    }, [onSaved]);

    const pending = attempt?.status === 'starting' || attempt?.status === 'waiting';
    const attemptId = attempt?.id;
    useEffect(() => {
        if (!connection || dialog !== 'chatgpt' || !attemptId || !pending || busy) return;
        let request: AbortController | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let active = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
        let closed = false;

        function pause() {
            clearTimeout(timer);
            request?.abort();
            request = undefined;
        }

        async function check() {
            if (!active || closed || request || !connection || !attemptId) return;
            const controller = new AbortController();
            request = controller;
            let repeat = true;
            try {
                const response = await modelCredentialsService.getChatGpt(connection, attemptId, controller.signal);
                if (controller.signal.aborted) return;
                accept(response);
                repeat = response.status === 'starting' || response.status === 'waiting';
            } catch (error) {
                if (controller.signal.aborted) return;
                if (error instanceof AssistantHttpError && error.status === 404) {
                    accept({ id: attemptId, status: 'expired' });
                    repeat = false;
                } else {
                    setFailure(requestFailure(error));
                }
            } finally {
                if (request === controller) request = undefined;
                if (repeat && active && !closed && !controller.signal.aborted) timer = setTimeout(check, 2000);
            }
        }

        const appState = AppState.addEventListener('change', next => {
            const nowActive = next === 'active';
            if (active === nowActive) return;
            active = nowActive;
            if (active) check();
            else pause();
        });
        if (active) check();
        return () => {
            closed = true;
            pause();
            appState.remove();
        };
    }, [accept, attemptId, busy, connection, dialog, pending]);

    const startChatGpt = async () => {
        const signal = lifecycle.current?.signal;
        if (busy || !connection || !signal) return;
        setBusy(true);
        setFailure(undefined);
        try {
            const next = await modelCredentialsService.startChatGpt(connection, signal);
            if (!signal.aborted) accept(next);
        } catch (error) {
            if (!signal.aborted) setFailure(requestFailure(error));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    const close = async () => {
        const signal = lifecycle.current?.signal;
        if (busy || !signal) return;
        if (connection && pending && attemptId) {
            setBusy(true);
            try {
                const response = await modelCredentialsService.cancelChatGpt(connection, attemptId, signal);
                if (signal.aborted) return;
                if (response.status === 'authorized') accept(response);
            } catch (error) {
                if (signal.aborted) return;
                if (!(error instanceof AssistantHttpError && error.status === 404)) {
                    setFailure(requestFailure(error));
                    return;
                }
            } finally {
                if (!signal.aborted) setBusy(false);
            }
        }
        setDialog(undefined);
        setAttempt(undefined);
        setFailure(undefined);
    };

    const saveDeepSeek = async (key: string) => {
        const signal = lifecycle.current?.signal;
        if (busy || !connection || !signal) return;
        const trimmed = key.trim();
        if (!/^[!-~]{1,1024}$/.test(trimmed)) {
            setFailure('invalidKey');
            return;
        }
        setBusy(true);
        setFailure(undefined);
        try {
            const outcome = await modelCredentialsService.saveDeepSeek(connection, trimmed, signal);
            if (signal.aborted) return;
            if (outcome === 'saved') {
                setDialog(undefined);
                setStatus(current => ({ ...current, deepseekConfigured: true }));
                setResult('deepSeekSaved');
                onSaved();
            } else {
                setFailure(outcome === 'invalid_key' ? 'invalidKey' : outcome === 'busy' ? 'busy' : 'validationFailed');
            }
        } catch (error) {
            if (!signal.aborted) setFailure(requestFailure(error));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    return {
        status, dialog, attempt, busy, failure, result, pending, startChatGpt, close, saveDeepSeek,
        open(provider: Provider) {
            setResult(undefined);
            setFailure(undefined);
            setAttempt(undefined);
            setDialog(provider);
        },
    };
}
