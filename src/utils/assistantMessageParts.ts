import type { AssistantMessage, AssistantReplyImage, ToolCallState } from '../types/assistantProtocol';

export type AssistantMessagePart =
    | { type: 'text'; key: string; text: string; startOffset: number; endOffset: number }
    | { type: 'tool'; key: string; tool: ToolCallState }
    | { type: 'image'; key: string; image: AssistantReplyImage; imageIndex: number };

/** Derive display bubbles without duplicating the canonical text or tool payloads. */
export function getAssistantMessageParts(
    message: Pick<AssistantMessage, 'content' | 'replyImages' | 'toolCalls' | 'toolCallPositions'>,
): AssistantMessagePart[] {
    const tools = new Map(message.toolCalls?.map((tool) => [tool.id, tool]));
    const positions = message.toolCallPositions ?? [];
    const offsets = new Map(positions.map((position) => [position.toolCallId, position.textOffset]));
    // Old history has no order information: preserve its existing tools-before-text fallback.
    const anchors: { part: Exclude<AssistantMessagePart, { type: 'text' }>; offset: number }[] = [
        ...[...tools.values()].map(tool => ({
            part: { type: 'tool' as const, key: `tool-${tool.id}`, tool },
            offset: offsets.get(tool.id) ?? 0,
        })),
        ...(message.replyImages ?? []).map((image, index) => ({
            part: { type: 'image' as const, key: `image-${index}`, image, imageIndex: index },
            offset: image.textOffset,
        })),
    ];
    for (const anchor of anchors) {
        anchor.offset = Number.isFinite(anchor.offset) ? Math.min(message.content.length, Math.max(0, anchor.offset)) : 0;
    }
    anchors.sort((a, b) => a.offset - b.offset);
    const parts: AssistantMessagePart[] = [];
    let cursor = 0;
    const appendText = (end: number) => {
        const text = message.content.slice(cursor, end);
        if (text.trim()) parts.push({ type: 'text', key: `text-${cursor}`, text, startOffset: cursor, endOffset: end });
        cursor = end;
    };
    for (const { part, offset } of anchors) {
        appendText(offset);
        parts.push(part);
    }
    appendText(message.content.length);
    return parts;
}

export type AssistantDisplayPart =
    | Exclude<AssistantMessagePart, { type: 'tool' }>
    | { type: 'tools'; key: string; tools: ToolCallState[] };

/** Adjacent calls share a surface; prose always breaks a tool group. */
export function getAssistantDisplayParts(message: AssistantMessage): AssistantDisplayPart[] {
    const groups: AssistantDisplayPart[] = [];
    for (const part of getAssistantMessageParts(message)) {
        const previous = groups[groups.length - 1];
        if (part.type !== 'tool') groups.push(part);
        else if (previous?.type === 'tools') previous.tools.push(part.tool);
        else groups.push({ type: 'tools', key: part.key, tools: [part.tool] });
    }
    return groups;
}
