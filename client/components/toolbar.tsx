// Formatting toolbar: centred on desktop, a swipeable strip on phones.
import { IconArrowBackUp, IconArrowForwardUp, IconBold, IconCode, IconH1, IconH2, IconH3, IconItalic, IconLink, IconList, IconListCheck, IconListNumbers, IconQuote, IconStrikethrough, IconTable } from '@tabler/icons-react';
import { getMarkRange } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { Button, IconButton, Input, Popover, PopoverContent, PopoverTrigger } from '../ui.tsx';

type Tool = { label: string; icon: React.ReactNode; run: (e: Editor) => void; active?: (e: Editor) => boolean };
const tools: (Tool | 'link' | null)[] = [
    { label: 'Bold', icon: <IconBold />, run: e => e.chain().focus().toggleBold().run(), active: e => e.isActive('bold') },
    { label: 'Italic', icon: <IconItalic />, run: e => e.chain().focus().toggleItalic().run(), active: e => e.isActive('italic') },
    { label: 'Strike', icon: <IconStrikethrough />, run: e => e.chain().focus().toggleStrike().run(), active: e => e.isActive('strike') },
    { label: 'Inline code', icon: <IconCode />, run: e => e.chain().focus().toggleCode().run(), active: e => e.isActive('code') },
    'link',
    null,
    { label: 'Heading 1', icon: <IconH1 />, run: e => e.chain().focus().toggleHeading({ level: 1 }).run(), active: e => e.isActive('heading', { level: 1 }) },
    { label: 'Heading 2', icon: <IconH2 />, run: e => e.chain().focus().toggleHeading({ level: 2 }).run(), active: e => e.isActive('heading', { level: 2 }) },
    { label: 'Heading 3', icon: <IconH3 />, run: e => e.chain().focus().toggleHeading({ level: 3 }).run(), active: e => e.isActive('heading', { level: 3 }) },
    null,
    { label: 'List', icon: <IconList />, run: e => e.chain().focus().toggleBulletList().run(), active: e => e.isActive('bulletList') },
    { label: 'Numbered list', icon: <IconListNumbers />, run: e => e.chain().focus().toggleOrderedList().run(), active: e => e.isActive('orderedList') },
    { label: 'Task list', icon: <IconListCheck />, run: e => e.chain().focus().toggleTaskList().run(), active: e => e.isActive('taskList') },
    { label: 'Quote', icon: <IconQuote />, run: e => e.chain().focus().toggleBlockquote().run(), active: e => e.isActive('blockquote') },
    { label: 'Table', icon: <IconTable />, run: e => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    null,
    { label: 'Undo', icon: <IconArrowBackUp />, run: e => e.chain().focus().undo().run() },
    { label: 'Redo', icon: <IconArrowForwardUp />, run: e => e.chain().focus().redo().run() },
];

function LinkTool({ editor, className }: { editor: Editor | null; className: string }) {
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState('');
    const [invalid, setInvalid] = useState(false);
    const state = editor?.state;
    const range = state && getMarkRange(state.selection.$from, state.schema.marks.link);
    const existing = range && state.selection.to <= range.to
        ? state.schema.marks.link.isInSet(state.doc.nodeAt(range.from)?.marks ?? [])?.attrs.href : undefined;

    const apply = (remove: boolean) => {
        if (!editor || editor.isDestroyed) return;
        const value = address.trim();
        const href = /^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(value) && !/\.md(?:#|$)/i.test(value) ? `https://${value}` : value;
        if (!remove && (!href || !editor.can().setLink({ href }))) return setInvalid(true);
        if (!remove && !existing && editor.state.selection.empty) {
            const { schema, tr } = editor.state;
            const label = schema.text(value, [schema.marks.link.create({ href })]);
            editor.view.dispatch(tr.replaceSelectionWith(label, false).scrollIntoView());
        } else {
            const chain = editor.chain().extendMarkRange('link');
            if (remove) chain.unsetLink().run();
            else chain.setLink({ href }).run();
        }
        editor.view.focus();
        setOpen(false);
    };

    return (
        <Popover open={open} onOpenChange={next => {
            if (next) { setAddress(existing ?? ''); setInvalid(false); }
            setOpen(next);
        }}>
            <PopoverTrigger asChild>
                <IconButton label="Link" className={className} disabled={!editor} aria-pressed={!!existing} onMouseDown={event => event.preventDefault()}>
                    <IconLink />
                </IconButton>
            </PopoverTrigger>
            <PopoverContent align="center" className="w-80 max-w-[calc(100vw-1rem)] p-3" onCloseAutoFocus={event => event.preventDefault()}>
                <form className="grid gap-3" onSubmit={event => { event.preventDefault(); apply(false); }}>
                    <label className="grid min-w-0 gap-2 text-sm font-medium">Link address
                        <Input className="min-w-0 font-normal" placeholder="https://… or /Note.md" value={address} autoCapitalize="none" spellCheck={false} aria-invalid={invalid}
                            onChange={event => { setAddress(event.target.value); setInvalid(false); }} />
                    </label>
                    {invalid && <p role="alert" className="text-sm text-destructive">Cannot apply this link here.</p>}
                    <div className="grid auto-cols-fr grid-flow-col gap-2">
                        {existing && <Button variant="outline" className="hover:text-destructive" onClick={() => apply(true)}>Remove link</Button>}
                        <Button type="submit" disabled={!address.trim()}>{existing ? 'Save' : 'Add link'}</Button>
                    </div>
                </form>
            </PopoverContent>
        </Popover>
    );
}

// `bare`: no frame, for the phone strip that fills the whole bar.
export function Toolbar({ editor, bare }: { editor: Editor | null; bare?: boolean }) {
    const buttonClass = bare ? 'aria-pressed:bg-accent' : 'size-8 aria-pressed:bg-accent';
    const [, tick] = useState(0);
    useEffect(() => {
        if (!editor) return;
        const update = () => tick(n => n + 1);
        editor.on('transaction', update);
        return () => { editor.off('transaction', update); };
    }, [editor]);
    return (
        <div role="toolbar" aria-label="Formatting" className={`scrollbar-none flex max-w-full min-w-0 items-center gap-0.5 overflow-x-auto ${bare ? '' : 'rounded-lg border border-border/50 bg-muted/25 p-0.5'}`}>
            {tools.map((tool, i) => tool === 'link' ? <LinkTool key="link" editor={editor} className={buttonClass} /> : tool ? (
                <IconButton
                    key={tool.label}
                    label={tool.label}
                    disabled={!editor}
                    aria-pressed={editor && tool.active ? tool.active(editor) : undefined}
                    className={buttonClass}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => editor && tool.run(editor)}
                >
                    {tool.icon}
                </IconButton>
            ) : <span key={i} className="mx-1 h-4 w-px shrink-0 bg-border" aria-hidden="true" />)}
        </div>
    );
}
