import React, { useEffect, useRef } from 'react';
import { EditorView, keymap, drawSelection, highlightSpecialChars, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';

export default function Editor({ initial, markdown, onChange }: {
    initial: string; markdown: boolean; onChange: (text: string) => void;
}) {
    const container = useRef<HTMLDivElement>(null);
    const change = useRef(onChange);
    useEffect(() => { change.current = onChange; }, [onChange]);
    useEffect(() => {
        const view = new EditorView({
            doc: initial, parent: container.current!,
            extensions: [
                lineNumbers(), highlightSpecialChars(), drawSelection(), history(), keymap.of([...defaultKeymap, ...historyKeymap]),
                EditorView.lineWrapping, syntaxHighlighting(defaultHighlightStyle), markdown ? markdownLanguage() : [],
                EditorView.updateListener.of(update => {
                    if (update.docChanged) change.current(update.state.doc.toString());
                }),
            ],
        });
        view.focus();
        return () => view.destroy();
    }, [initial, markdown]);
    return <div className="sp-editor" ref={container}/>;
}
