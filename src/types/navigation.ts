import { NavigatorScreenParams } from '@react-navigation/native';
import type { RecordingDownload } from '../services/recordingLibrary';

export interface ChatNotificationTarget {
    messageId: string;
    serverIdentity: string;
}

export interface ChatArticleReference {
    title: string;
    filePath: string;
    serverIdentity: string;
}

export type MainTabParamList = {
    Chat: NavigatorScreenParams<ChatStackParamList> | undefined;
    Space: undefined;
    Recording: undefined;
    Flash: undefined;
    Me: undefined;
};

export type ChatStackParamList = {
    ChatScreen: { notificationTarget?: ChatNotificationTarget; articleReference?: ChatArticleReference } | undefined;
    WorkRecords: undefined;
};

export type RecordingStackParamList = {
    Recordings: undefined;
};

export type RootStackParamList = {
    MainTabs: NavigatorScreenParams<MainTabParamList>;
    Moments: undefined;
    TaskDetail: { taskId: string; connectionKey: string };
    RecordMeeting: { autoStart: boolean };
    RecordingSettings: undefined;
    RecordingDetail: { recordingId: string; download?: RecordingDownload };
    Preview: { filePath: string; source: 'server' | 'webdav'; title?: string;
        workspace?: boolean;
        initialLine?: number;
        chatFile?: { serverIdentity: string };
        moment?: { id: string; serverIdentity: string } }
        | { source: 'message'; text: string; filePath?: never; title?: never; workspace?: never; chatFile?: never; moment?: never };
    Editor: { filePath: string; source?: 'server' | 'webdav' | 'local'; initialContent?: string; title?: string; expectedMtime?: number; expectedEtag?: string };
    FlashSearch: undefined;
    FlashNoteEditor: { flashNoteId: string; noteFilePath?: string; initialContent?: string };
    FlashNoteConfig: undefined; // 闪念笔记设置页面
    About: undefined; // 关于页面
    PermissionInfo: undefined; // 权限说明页面
    ConnectionSettings: undefined; // 服务端与云端连接设置
    AgentConfig: undefined; // AI 智能体配置页面
    Connectors: undefined;
    AppSettings: undefined; // App 设置页面（阅读与显示、通知）
    ServerFileList: { initialPath?: string; folder: 'workspace' | 'permanentNotes' } | undefined;
    CloudFileList: { prefix?: string } | undefined;
};
