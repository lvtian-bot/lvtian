import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

interface TabSwipeLockApi {
    setLocked: (token: symbol, locked: boolean) => void;
}

const noopApi: TabSwipeLockApi = {
    setLocked: () => {},
};

export const TabSwipeLockContext = createContext<TabSwipeLockApi>(noopApi);

export function useTabSwipeLock(locked: boolean) {
    const { setLocked } = useContext(TabSwipeLockContext);
    const tokenRef = useRef<symbol | undefined>(undefined);
    if (!tokenRef.current) {
        tokenRef.current = Symbol('tab-swipe-lock');
    }

    useEffect(() => {
        const token = tokenRef.current!;
        if (!locked) {
            setLocked(token, false);
            return;
        }
        setLocked(token, true);
        return () => {
            setLocked(token, false);
        };
    }, [locked, setLocked]);
}

export function useTabSwipeLockController() {
    const tokensRef = useRef<Set<symbol>>(new Set());
    const [locked, setLockedState] = useState(false);

    const setLocked = useCallback((token: symbol, next: boolean) => {
        const tokens = tokensRef.current;
        const had = tokens.has(token);
        if (next === had) return;
        if (next) tokens.add(token);
        else tokens.delete(token);
        setLockedState(tokens.size > 0);
    }, []);

    const api = useMemo<TabSwipeLockApi>(() => ({ setLocked }), [setLocked]);

    return { locked, api };
}
