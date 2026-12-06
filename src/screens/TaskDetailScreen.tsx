import React, { useEffect } from 'react';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import { useAutomaticTaskCatalog } from '../components/AutomaticTaskCatalogProvider';
import { AutomaticTaskDetail } from '../components/AutomaticTaskDetail';
import type { RootStackParamList } from '../types/navigation';

export function TaskDetailScreen({ navigation, route }: NativeStackScreenProps<RootStackParamList, 'TaskDetail'>) {
    const focused = useIsFocused();
    const { tasks, connectionKey, catalogRevision, manualRefreshing, error, refresh } = useAutomaticTaskCatalog(true);
    const task = route.params.connectionKey === connectionKey
        ? tasks.find(item => item.id === route.params.taskId)
        : undefined;

    useEffect(() => {
        if (!task && focused) navigation.goBack();
    }, [task, focused, navigation]);

    if (!task) return null;

    return <AutomaticTaskDetail task={task} onClose={navigation.goBack}
        catalogRevision={catalogRevision} catalogRefreshing={manualRefreshing}
        catalogError={error} onRefreshCatalog={() => { refresh('detail'); }} />;
}
