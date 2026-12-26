import type { TFunction } from 'i18next';

/** 把工具原始摘要转成给用户看的一句话；不改变服务端保存的原始输入输出。 */
export function formatToolSummaryLocalized(
    tool: { summary?: string; name?: string; input?: Record<string, unknown> },
    t: TFunction
): string {
    const name = tool.name?.split('.').pop()?.toLowerCase();
    const inputText = (key: string) => {
        const value = tool.input?.[key];
        return typeof value === 'string' ? value.trim() : '';
    };
    if (name && ['bash', 'pwsh', 'sh', 'shell', 'terminal', 'exec', 'execute', 'cmd', 'run_code'].includes(name)) {
        const description = inputText('description');
        if (description) return description;
        const command = inputText('command') || inputText('cmd') || inputText('script');
        if (command) return command.startsWith('$') ? command : `$ ${command}`;
    }
    const fileActions: Record<string, string> = {
        read: 'assistant.toolActionRead',
        read_image: 'assistant.toolActionRead',
        read_file: 'assistant.toolActionRead',
        write: 'assistant.toolActionWrite',
        write_file: 'assistant.toolActionWrite',
        edit: 'assistant.toolActionEdit',
        edit_file: 'assistant.toolActionEdit',
    };
    const filePath = inputText('file_path') || inputText('path') || inputText('filePath') || inputText('target') || inputText('file');
    if (name && fileActions[name] && filePath) {
        return `${t(fileActions[name])} ${filePath}`;
    }
    if (name && ['grep', 'glob'].includes(name) && inputText('pattern')) {
        return `${t('assistant.toolActionSearch')} ${inputText('pattern')}${filePath ? ` · ${filePath}` : ''}`;
    }
    if (name === 'web_fetch' && inputText('url')) {
        return `${t('assistant.toolActionFetch')} ${inputText('url')}`;
    }
    if (name === 'web_search' && Array.isArray(tool.input?.queries)) {
        const queries = tool.input.queries.filter((query): query is string => typeof query === 'string').join(', ');
        if (queries) return `${t('assistant.toolActionSearch')} ${queries}`;
    }
    const summary = tool.summary;
    if (!summary) return tool.name || '';
    if (summary.startsWith('$')) {
        return summary;
    }
    const match = summary.match(/^([a-zA-Z_]+):\s*(.*)$/);
    if (match) {
        const [, action, rest] = match;
        const lowerAction = action.toLowerCase();
        let localizedAction: string | null = null;
        if (lowerAction === 'read') {
            localizedAction = t('assistant.toolActionRead', { defaultValue: '读取' });
        } else if (lowerAction === 'write') {
            localizedAction = t('assistant.toolActionWrite', { defaultValue: '写入' });
        } else if (lowerAction === 'edit') {
            localizedAction = t('assistant.toolActionEdit', { defaultValue: '编辑' });
        } else if (lowerAction === 'search' || lowerAction === 'find') {
            localizedAction = t('assistant.toolActionSearch', { defaultValue: '搜索' });
        } else if (lowerAction === 'fetch') {
            localizedAction = t('assistant.toolActionFetch', { defaultValue: '访问' });
        } else if (lowerAction === 'file') {
            localizedAction = t('assistant.toolActionFile', { defaultValue: '文件' });
        }
        if (localizedAction) {
            return rest ? `${localizedAction} ${rest}` : localizedAction;
        }
    }
    return summary;
}
