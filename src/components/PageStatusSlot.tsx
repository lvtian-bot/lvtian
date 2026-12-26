import React, { createContext, useContext, useLayoutEffect, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';

// 多个标签共用一个顶栏时，仅把当前标签的反馈挂到标题旁。
type Publish = (status: React.ReactNode) => void;
const Publisher = createContext<Publish | undefined>(undefined);
const Status = createContext<React.ReactNode>(null);

export function PageStatusProvider({ children }: React.PropsWithChildren) {
    const [status, setStatus] = useState<React.ReactNode>(null);
    return <Publisher.Provider value={setStatus}><Status.Provider value={status}>{children}</Status.Provider></Publisher.Provider>;
}

export function PageStatusSlot() { return <>{useContext(Status)}</>; }

function CurrentStatus({ publish, children }: React.PropsWithChildren<{ publish: Publish }>) {
    const focused = useIsFocused();
    useLayoutEffect(() => {
        if (!focused) return;
        publish(children);
        return () => publish(null);
    }, [publish, children, focused]);
    return null;
}

export function PageStatus({ children }: React.PropsWithChildren) {
    const publish = useContext(Publisher);
    return publish ? <CurrentStatus publish={publish}>{children}</CurrentStatus> : <>{children}</>;
}
