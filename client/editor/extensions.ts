// Browser-only editor behaviour layered on the shared schema: code block
// previews, `/` commands, `[[` note links, in-note find and heading anchors.
// None of these change what is stored.
import { escapeForRegEx, Extension, Node as TiptapNode, type AnyExtension, type Editor, type Range } from '@tiptap/core';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import Heading from '@tiptap/extension-heading';
import Image from '@tiptap/extension-image';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import Suggestion, { type SuggestionProps } from '@tiptap/suggestion';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { toast } from 'sonner';
import { ApiError } from '../api.ts';
import { imageFrame, resizeHandle } from './image.ts';
import { extensions as shared, slug, starterKit } from '../../shared/schema.ts';
import { createLazyLowlight, lazyLanguages } from './lowlight.ts';
import { preview } from './preview.ts';

// Diagram previews (and Mermaid's 3 MB library) load only when a diagram
// scrolls into view.
type Mounted = { render: (language: string, source: string, onCode: () => void) => void; unmount: () => void };
function mountPreview(element: HTMLElement): Mounted {
    let mounted: Mounted | undefined;
    let pending: Parameters<Mounted['render']> | undefined;
    let gone = false;
    const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        void import('./previews.tsx').then(module => {
            if (gone) return;
            mounted = module.mountPreview(element);
            if (pending) mounted.render(...pending);
        });
    }, { rootMargin: '600px 0px' });
    element.style.minHeight = '240px';
    observer.observe(element);
    return {
        render: (...args) => { pending = args; mounted?.render(...args); },
        unmount: () => { gone = true; observer.disconnect(); mounted?.unmount(); },
    };
}

const previewable = (language?: string | null) => ['html', 'mermaid', 'archify'].includes((language ?? '').toLowerCase());

const languageNames = new Map(Object.entries({
    archify: 'Archify', cpp: 'C++', csharp: 'C#', css: 'CSS', graphql: 'GraphQL', html: 'HTML', ini: 'INI',
    javascript: 'JavaScript', json: 'JSON', mermaid: 'Mermaid', objectivec: 'Objective-C', php: 'PHP',
    'php-template': 'PHP template', plaintext: 'Plain text', 'python-repl': 'Python REPL', scss: 'SCSS',
    sql: 'SQL', typescript: 'TypeScript', vbnet: 'VB.NET', wasm: 'WebAssembly', xml: 'XML', yaml: 'YAML',
}));
const languageName = (id: string) => languageNames.get(id) ?? id.charAt(0).toUpperCase() + id.slice(1);

// Code blocks: language picker, copy, and Preview/Code for html, mermaid and archify.
function codeBlock(onHighlight: () => void) {
    const lowlight = createLazyLowlight(onHighlight);
    const languages = [...lowlight.listLanguages(), ...Object.keys(lazyLanguages), 'html', 'mermaid', 'archify']
        .filter(id => id !== 'plaintext').sort((a, b) => languageName(a).localeCompare(languageName(b)));
    return CodeBlockLowlight.extend({
        addNodeView() {
            return ({ node, editor, getPos }) => {
                let current = node;
                // A freshly typed fence needs an editable source before it can be previewed.
                let showing = !!node.textContent && ['mermaid', 'archify'].includes(node.attrs.language);
                let frame: HTMLIFrameElement | undefined;
                let preview$: ReturnType<typeof mountPreview> | undefined;
                let holder: HTMLDivElement | undefined;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const dom = document.createElement('div');
                dom.className = 'not-prose my-4 min-w-0';
                const pre = document.createElement('pre');
                pre.className = 'overflow-x-auto rounded-lg px-4 py-3 text-sm';
                const header = document.createElement('div');
                header.contentEditable = 'false';
                header.className = 'sticky left-0 mb-2 flex items-center justify-between gap-2 font-sans text-xs text-muted-foreground print:hidden';
                const label = document.createElement('span');
                label.className = 'min-w-0 truncate';
                const picker = document.createElement('select');
                picker.className = 'code-language h-7 min-w-0 cursor-pointer rounded-md bg-transparent px-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring';
                picker.setAttribute('aria-label', 'Code language');
                picker.add(new Option('Plain text', ''));
                for (const id of languages) picker.add(new Option(languageName(id), id));
                picker.onchange = () => {
                    if (editor.isDestroyed || !editor.isEditable) return;
                    const pos = getPos();
                    if (pos === undefined) return;
                    const { tr, selection } = editor.state;
                    const block = tr.doc.nodeAt(pos);
                    if (block?.type !== current.type) return;
                    tr.setNodeMarkup(pos, undefined, { ...block.attrs, language: picker.value || null });
                    if (selection.$from.parent !== block || !selection.$from.sameParent(selection.$to)) {
                        tr.setSelection(TextSelection.create(tr.doc, pos + 1));
                    }
                    editor.view.dispatch(tr);
                    editor.view.focus();
                };
                const actions = document.createElement('div');
                actions.className = 'flex items-center gap-1';
                const toggle = document.createElement('button');
                toggle.type = 'button';
                toggle.className = 'h-7 rounded-md px-2 font-medium hover:bg-accent';
                toggle.onclick = event => { event.preventDefault(); showing = !showing; render(); };
                const copy = document.createElement('button');
                copy.type = 'button';
                copy.className = 'h-7 rounded-md px-2 font-medium hover:bg-accent';
                copy.textContent = 'Copy';
                copy.setAttribute('aria-label', 'Copy code');
                copy.onclick = async event => {
                    event.preventDefault();
                    await navigator.clipboard?.writeText(current.textContent);
                    copy.textContent = 'Copied';
                    setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
                };
                actions.append(toggle, copy);
                header.append(picker, label, actions);
                const code = document.createElement('code');
                code.style.display = 'block';
                pre.append(header, code);
                dom.append(pre);

                function render() {
                    clearTimeout(timer);
                    const language = (current.attrs.language || 'text').toLowerCase();
                    const can = previewable(language);
                    if (!can) showing = false;
                    const selected = language === 'text' || language === 'plaintext' ? '' : language;
                    // Preserve aliases and custom fences imported from Markdown.
                    if (picker.value !== selected) {
                        picker.value = selected;
                        if (picker.selectedIndex < 0) picker.add(new Option(language, selected, false, true));
                    }
                    label.textContent = languageName(selected || 'plaintext');
                    code.className = `language-${language}`;
                    toggle.hidden = !can;
                    toggle.textContent = showing ? 'Code' : 'Preview';
                    toggle.setAttribute('aria-label', showing ? `Show ${language} code` : `Preview ${language}`);
                    toggle.setAttribute('aria-pressed', String(showing));
                    code.style.display = showing ? 'none' : 'block';
                    pre.hidden = showing && language !== 'html';
                    if (showing && language === 'html') {
                        if (!frame) {
                            frame = document.createElement('iframe');
                            frame.title = 'HTML preview';
                            frame.setAttribute('sandbox', '');
                            frame.referrerPolicy = 'no-referrer';
                            frame.className = 'block h-80 max-h-[60dvh] w-full rounded-b-lg border border-t-0 bg-white';
                            dom.append(frame);
                        }
                        frame.srcdoc = preview(current.textContent);
                        pre.style.borderBottomLeftRadius = pre.style.borderBottomRightRadius = '0';
                    } else {
                        frame?.remove();
                        frame = undefined;
                        pre.style.borderBottomLeftRadius = pre.style.borderBottomRightRadius = '';
                    }
                    if (showing && language !== 'html') {
                        if (!holder) {
                            holder = document.createElement('div');
                            holder.contentEditable = 'false';
                            dom.append(holder);
                            preview$ = mountPreview(holder);
                        }
                        preview$!.render(language, current.textContent, () => {
                            showing = false;
                            render();
                            const pos = getPos();
                            if (editor.isEditable && pos !== undefined) editor.commands.setTextSelection(pos + 1);
                        });
                    } else if (holder) {
                        preview$?.unmount();
                        holder.remove();
                        holder = preview$ = undefined;
                    }
                }
                render();

                return {
                    dom,
                    contentDOM: code,
                    update(updated) {
                        if (updated.type !== current.type) return false;
                        const languageChanged = updated.attrs.language !== current.attrs.language;
                        const textChanged = updated.textContent !== current.textContent;
                        current = updated;
                        if (languageChanged) { showing = false; render(); }
                        else if (textChanged && showing) { clearTimeout(timer); timer = setTimeout(render, 150); }
                        return true;
                    },
                    stopEvent: event => header.contains(event.target as Node) || event.target === frame || !!holder?.contains(event.target as Node),
                    ignoreMutation: mutation => (mutation.type !== 'selection' && !code.contains(mutation.target)) || (mutation.type === 'attributes' && mutation.target === code),
                    destroy() {
                        clearTimeout(timer);
                        preview$?.unmount();
                    },
                };
            };
        },
    }).configure({ lowlight, defaultLanguage: null });
}

// Images and attachments resolve through the API relative to the note.
const image = (src: (href: string) => string) =>
    Image.extend({
        // Keep resolved API URLs and download controls out of clipboard HTML.
        addNodeView() {
            return props => {
                const { HTMLAttributes } = props;
                const raw = String(HTMLAttributes.src ?? '');
                const img = document.createElement('img');
                for (const attr of ['alt', 'title', 'width', 'height']) {
                    if (HTMLAttributes[attr] != null) img.setAttribute(attr, String(HTMLAttributes[attr]));
                }
                img.loading = 'lazy';
                const external = /^(https?:|data:)/i.test(raw);
                img.src = external ? raw : src(raw);
                const dom = imageFrame(img, external ? undefined : raw);
                dom.append(resizeHandle(img, props));
                return {
                    dom,
                    stopEvent: event => event.target instanceof Element && !!event.target.closest('a[download], .image-resize'),
                };
            };
        },
    }).configure({ inline: true });

// --- Suggestions (`/` and `[[`) --------------------------------------------

export type MenuState<T> = { items: T[]; index: number; rect: DOMRect | null; select: (item: T) => void } | null;

function suggestion<T>(name: string, char: string, items: (query: string) => T[] | Promise<T[]>, pick: (editor: Editor, range: Range, item: T) => void, show: (state: MenuState<T>) => void) {
    let state: MenuState<T> = null;
    const update = (props: SuggestionProps<T, T>) => {
        state = { items: props.items, index: 0, rect: props.clientRect?.() ?? null, select: item => props.command(item) };
        show(state);
    };
    return Extension.create({
        name,
        addProseMirrorPlugins() {
            return [
                Suggestion<T, T>({
                    editor: this.editor,
                    pluginKey: new PluginKey(name),
                    char,
                    allowSpaces: char === '[[',
                    startOfLine: false,
                    items: ({ query }) => items(query),
                    command: ({ editor, range, props }) => pick(editor, range, props),
                    render: () => ({
                        onStart: update,
                        onUpdate: update,
                        onExit: () => { state = null; show(null); },
                        onKeyDown: ({ event }) => {
                            if (!state?.items.length) return false;
                            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                const step = event.key === 'ArrowDown' ? 1 : -1;
                                state = { ...state, index: (state.index + step + state.items.length) % state.items.length };
                                show(state);
                                return true;
                            }
                            if (event.key === 'Enter' || event.key === 'Tab') {
                                state.select(state.items[state.index]);
                                return true;
                            }
                            if (event.key === 'Escape') { show(null); return true; }
                            return false;
                        },
                    }),
                }),
            ];
        },
    });
}

export type Command = { title: string; keywords: string; run: (editor: Editor) => void };
export const commands: Command[] = [
    { title: 'Text', keywords: 'paragraph p', run: e => e.chain().focus().setParagraph().run() },
    { title: 'Heading 1', keywords: 'h1 title', run: e => e.chain().focus().toggleHeading({ level: 1 }).run() },
    { title: 'Heading 2', keywords: 'h2 subtitle', run: e => e.chain().focus().toggleHeading({ level: 2 }).run() },
    { title: 'Heading 3', keywords: 'h3', run: e => e.chain().focus().toggleHeading({ level: 3 }).run() },
    { title: 'Bullet list', keywords: 'ul unordered', run: e => e.chain().focus().toggleBulletList().run() },
    { title: 'Numbered list', keywords: 'ol ordered', run: e => e.chain().focus().toggleOrderedList().run() },
    { title: 'Task list', keywords: 'todo checkbox', run: e => e.chain().focus().toggleTaskList().run() },
    { title: 'Quote', keywords: 'blockquote', run: e => e.chain().focus().toggleBlockquote().run() },
    { title: 'Code block', keywords: 'pre code', run: e => e.chain().focus().setCodeBlock().run() },
    { title: 'Table', keywords: 'grid', run: e => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { title: 'Divider', keywords: 'hr rule line', run: e => e.chain().focus().setHorizontalRule().run() },
    { title: 'Mermaid', keywords: 'diagram chart flow', run: e => e.chain().focus().insertContent({ type: 'codeBlock', attrs: { language: 'mermaid' }, content: [{ type: 'text', text: 'graph TD\n  A --> B' }] }).run() },
    { title: 'Archify diagram', keywords: 'architecture json diagram', run: e => e.chain().focus().insertContent({ type: 'codeBlock', attrs: { language: 'archify' }, content: [{ type: 'text', text: '{\n  "diagram_type": "architecture",\n  "components": [\n    { "id": "app", "label": "App", "pos": [40, 40] }\n  ]\n}' }] }).run() },
    { title: 'HTML preview', keywords: 'html iframe', run: e => e.chain().focus().insertContent({ type: 'codeBlock', attrs: { language: 'html' }, content: [{ type: 'text', text: '<p>Hello</p>' }] }).run() },
    { title: 'Link to note', keywords: 'link page note [[', run: e => e.chain().focus().insertContent('[[').run() },
    { title: 'Image or file', keywords: 'image picture photo upload attachment file', run: e => void (e.storage as unknown as { uploads: { pick: () => Promise<void> } }).uploads.pick() },
];

export type NoteLink = { id: number; name: string; path: string; href: string };

// --- Find in note ----------------------------------------------------------

export const findKey = new PluginKey<{ query: string; index: number; matches: Range[] }>('find');

export function replaceMatches(editor: Editor, text: string, all: boolean) {
    if (editor.isDestroyed || !editor.isEditable) return;
    const state = editor.state;
    const { matches, index } = findKey.getState(state)!;
    if (!matches.length) return;
    // Work backwards so every range still refers to the original text and marks.
    const tr = state.tr;
    const targets = all ? matches : [matches[index]];
    for (let i = targets.length - 1; i >= 0; i--) {
        const { from, to } = targets[i];
        if (text) tr.replaceWith(from, to, state.schema.text(text, state.doc.nodeAt(from)?.marks));
        else tr.delete(from, to);
    }
    tr.setMeta(findKey, all ? { index: 0 } : { after: matches[index].from + text.length });
    // Keep each command separate from nearby typing in collaborative undo.
    const undo = yUndoPluginKey.getState(state)?.undoManager;
    undo?.stopCapturing();
    editor.view.dispatch(tr);
    undo?.stopCapturing();
}

const Find = Extension.create({
    name: 'find',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: findKey,
                state: {
                    init: () => ({ query: '', index: 0, matches: [] as Range[] }),
                    apply(tr, value) {
                        const meta = tr.getMeta(findKey) as { query?: string; index?: number; after?: number } | undefined;
                        if (!meta && (!tr.docChanged || !value.query)) return value;
                        if (!tr.docChanged && meta?.index !== undefined && meta.query === undefined) return { ...value, index: meta.index };
                        const query = meta?.query ?? value.query;
                        const matches: Range[] = [];
                        if (query) {
                            // Case conversion can change string length. Use offsets in the original text.
                            const needle = new RegExp(escapeForRegEx(query), 'gi');
                            tr.doc.descendants((node, pos) => {
                                if (!node.isText) return;
                                for (const match of node.text!.matchAll(needle)) {
                                    const from = pos + match.index;
                                    matches.push({ from, to: from + match[0].length });
                                }
                            });
                        }
                        const after = meta?.after;
                        const index = after === undefined ? Math.max(0, Math.min(meta?.index ?? value.index, matches.length - 1))
                            : Math.max(0, matches.findIndex(match => match.from >= after));
                        return { query, index, matches };
                    },
                },
                props: {
                    decorations(state) {
                        const { matches, index } = findKey.getState(state)!;
                        return DecorationSet.create(state.doc, matches.map((m, i) => Decoration.inline(m.from, m.to, { class: i === index ? 'find-match find-current' : 'find-match' })));
                    },
                },
            }),
        ];
    },
});

// Broken-link styling as decorations, so ProseMirror owns the DOM. Rebuilt
// only when links may have changed; plain typing just maps the set.
function linkDecorations(doc: import('@tiptap/pm/model').Node, exists: (href: string) => boolean | undefined) {
    const decorations: Decoration[] = [];
    doc.descendants((node, pos) => {
        if (!node.isText) return;
        const link = node.marks.find(mark => mark.type.name === 'link');
        if (link && exists(String(link.attrs.href ?? '')) === false) {
            decorations.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'broken-link', title: 'This note no longer exists' }));
        }
    });
    return DecorationSet.create(doc, decorations);
}
const anchorsKey = new PluginKey<DecorationSet>('anchors');
const Anchors = (exists: (href: string) => boolean | undefined) => Extension.create({
    name: 'anchors',
    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: anchorsKey,
                state: {
                    init: (_, state) => linkDecorations(state.doc, exists),
                    apply(tr, value, _old, state) {
                        if (!tr.docChanged && !tr.getMeta(anchorsKey)) return value;
                        // Typing plain text never adds, removes or retargets a link.
                        const linksMayChange = tr.getMeta(anchorsKey) || tr.steps.some(step => {
                            const json = step.toJSON() as { stepType?: string; slice?: { content?: { type?: string; marks?: unknown[] }[] } };
                            return json.stepType !== 'replace' || (json.slice?.content ?? []).some(n => n.type !== 'text' || n.marks?.length);
                        });
                        return linksMayChange ? linkDecorations(state.doc, exists) : value.map(tr.mapping, tr.doc);
                    },
                },
                props: { decorations: state => anchorsKey.getState(state) },
                // Duplicate heading ids get `-1`, `-2` (rare; most notes have none).
                view: view => {
                    let frame = 0;
                    const dedupe = () => {
                        cancelAnimationFrame(frame);
                        frame = requestAnimationFrame(() => {
                            const seen = new Map<string, number>();
                            for (const heading of view.dom.querySelectorAll<HTMLElement>(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6')) {
                                const base = heading.dataset.anchor ?? heading.id;
                                const n = seen.get(base) ?? 0;
                                seen.set(base, n + 1);
                                const id = n ? `${base}-${n}` : base;
                                if (heading.id !== id) { heading.dataset.anchor = base; heading.id = id; }
                            }
                        });
                    };
                    dedupe();
                    return { update: (v, prev) => { if (!prev.doc.eq(v.state.doc)) dedupe(); }, destroy: () => cancelAnimationFrame(frame) };
                },
            }),
        ];
    },
});
// Headings render their anchor id from their own text (no decoration set).
// A node view updates it in place when the text changes.
const AnchoredHeading = Heading.extend({
    addNodeView() {
        return ({ node }) => {
            const dom = document.createElement(`h${node.attrs.level}`);
            dom.id = slug(node.textContent) || 'section';
            let current = node;
            return {
                dom,
                contentDOM: dom,
                update(updated) {
                    if (updated.type !== current.type || updated.attrs.level !== current.attrs.level) return false;
                    if (updated.textContent !== current.textContent) {
                        delete dom.dataset.anchor;
                        dom.id = slug(updated.textContent) || 'section';
                    }
                    current = updated;
                    return true;
                },
                ignoreMutation: mutation => mutation.type === 'attributes',
            };
        };
    },
});
// Re-check links after the tree changes (e.g. a note was deleted).
export const refreshAnchors = (editor: Editor) => editor.view.dispatch(editor.state.tr.setMeta(anchorsKey, true));

// Copying a selection also places Markdown on the clipboard as plain text.
const CopyMarkdown = (toMarkdown: (editor: Editor) => string) =>
    Extension.create({
        name: 'copyMarkdown',
        addProseMirrorPlugins() {
            const editor = this.editor;
            return [
                new Plugin({
                    props: {
                        handleDOMEvents: {
                            copy(_view, event) {
                                if (editor.state.selection.empty || !event.clipboardData) return false;
                                const html = (() => { const div = document.createElement('div'); div.append(editor.view.serializeForClipboard(editor.state.selection.content()).dom); return div.innerHTML; })();
                                event.clipboardData.setData('text/html', html);
                                event.clipboardData.setData('text/plain', toMarkdown(editor));
                                event.preventDefault();
                                return true;
                            },
                        },
                    },
                }),
            ];
        },
    });

// Pasted or dropped files upload next to the note; images are inserted as
// images, other files as links. Text pastes are left to the editor.
export const pickFile = (accept = '') =>
    new Promise<File[]>(resolve => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = accept;
        input.onchange = () => resolve([...(input.files ?? [])]);
        input.click();
    });

export async function insertFiles(editor: Editor, files: File[], upload: (file: File) => Promise<{ src: string; name: string; image: boolean }>, at?: number) {
    if (!files.length || editor.isDestroyed || !editor.isEditable) return;
    const { selection, schema } = editor.state;
    let start = editor.utils.createMappablePosition(at ?? selection.from);
    let end = editor.utils.createMappablePosition(at ?? selection.to);
    const track = ({ transaction }: { transaction: Transaction }) => {
        if (!transaction.docChanged) return;
        start = editor.utils.getUpdatedPosition(start, transaction).position;
        end = editor.utils.getUpdatedPosition(end, transaction).position;
    };
    const content = [];
    editor.on('transaction', track);
    try {
        for (const file of files) {
            if (editor.isDestroyed) return;
            try {
                const done = await upload(file);
                const node = done.image
                    ? schema.nodes.image.create({ src: done.src, alt: done.name })
                    : schema.text(done.name, [schema.marks.link.create({ href: done.src })]);
                content.push(node, schema.text(' '));
            } catch (error) {
                if (!(error instanceof ApiError)) toast.error(`Could not upload ${file.name || 'file'}.`);
            }
        }
    } finally {
        editor.off('transaction', track);
    }
    if (!content.length || editor.isDestroyed || !editor.isEditable) return;
    // One replacement: inserting the space separately can overwrite the selected image.
    editor.view.dispatch(editor.state.tr.replaceWith(start.position, end.position, content));
    if (at !== undefined) editor.view.focus();
}

const Uploads = (upload: (file: File) => Promise<{ src: string; name: string; image: boolean }>) =>
    Extension.create<unknown, { pick: () => Promise<void> }>({
        name: 'uploads',
        addStorage() {
            return { pick: async () => {} };
        },
        onCreate() {
            this.storage.pick = async () => insertFiles(this.editor, await pickFile(), upload);
        },
        addProseMirrorPlugins() {
            const editor = this.editor;
            return [
                new Plugin({
                    props: {
                        handlePaste(_view, event) {
                            const files = [...(event.clipboardData?.files ?? [])];
                            if (!files.length || !editor.isEditable) return false;
                            void insertFiles(editor, files, upload);
                            return true;
                        },
                        handleDrop(view, event) {
                            const files = [...(event.dataTransfer?.files ?? [])];
                            if (!files.length || !editor.isEditable) return false;
                            const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
                            void insertFiles(editor, files, upload, at);
                            return true;
                        },
                    },
                }),
            ];
        },
    });

// Table editing re-checks every changed block for broken tables on each
// transaction (over a second when a large note first syncs). Notes without a
// table skip it; with tables it runs as before.
const LightTable = (table: AnyExtension) =>
    (table as TiptapNode).extend({
        addProseMirrorPlugins() {
            return (this.parent?.() ?? []).map(plugin => {
                const append = plugin.spec.appendTransaction;
                if (!append) return plugin;
                return new Plugin({
                    ...plugin.spec,
                    appendTransaction(trs, oldState, state) {
                        let hasTable = false;
                        state.doc.forEach(node => { if (node.type.name === 'table') hasTable = true; });
                        return hasTable ? append.call(plugin, trs, oldState, state) : null;
                    },
                });
            });
        },
    });

const MarkdownKeys = Extension.create({
    name: 'markdownKeys',
    // Handle standalone fences and list markers before the default split/join keymaps.
    priority: 200,
    addKeyboardShortcuts() {
        const removeMarker = () => {
            const { selection } = this.editor.state;
            if (!this.editor.isEditable || !(selection instanceof TextSelection) || !selection.empty) return false;
            const { $from } = selection;
            if ($from.parentOffset !== 0 || $from.index(-1) !== 0) return false;
            const item = $from.node(-1).type.name;
            if (item !== 'listItem' && item !== 'taskItem') return false;
            return this.editor.commands.liftListItem(item);
        };
        const startCode = () => {
            const { selection, schema, tr } = this.editor.state;
            const { $from, empty } = selection;
            if (!this.editor.isEditable || !empty || $from.parent.type !== schema.nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
            const match = /^```([\w.+#-]*)$/.exec($from.parent.textContent);
            if (!match || match[0].length !== $from.parentOffset || !$from.node(-1).canReplaceWith($from.index(-1), $from.indexAfter(-1), schema.nodes.codeBlock)) return false;
            const start = $from.start();
            tr.delete(start, $from.pos).setBlockType(start, start, schema.nodes.codeBlock, { language: match[1].toLowerCase() || null });
            this.editor.view.dispatch(tr.scrollIntoView());
            return true;
        };
        const selectCode = () => {
            const { $from, $to } = this.editor.state.selection;
            if ($from.parent.type.name !== 'codeBlock' || !$from.sameParent($to)) return false;
            return this.editor.commands.setTextSelection({ from: $from.start(), to: $from.end() });
        };
        return { Backspace: removeMarker, Delete: removeMarker, Enter: startCode, 'Mod-a': selectCode };
    },
});

const TitleSlot = Extension.create({
    name: 'titleSlot',
    addProseMirrorPlugins() {
        const editor = this.editor;
        return [new Plugin({ props: {
            decorations(state) {
                const title = state.doc.firstChild;
                if (!editor.isEditable || title?.type.name !== 'heading' || title.attrs.level !== 1 || state.doc.maybeChild(1)?.type.name === 'subheader') return null;
                return DecorationSet.create(state.doc, [Decoration.widget(title.nodeSize, () => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'add-subheader';
                    button.setAttribute('aria-label', 'Add subheader');
                    let lastTap = -Infinity;
                    button.onmousedown = event => event.preventDefault();
                    button.onclick = event => {
                        // Touch browsers can report both taps as single clicks. Keyboard activation has detail 0.
                        if (event.detail === 1) {
                            if (!(event instanceof PointerEvent) || event.pointerType !== 'touch') return;
                            const elapsed = event.timeStamp - lastTap;
                            lastTap = event.timeStamp;
                            if (elapsed > 400) return;
                        }
                        const { doc, schema, tr } = editor.state;
                        const pos = doc.firstChild!.nodeSize;
                        tr.insert(pos, schema.nodes.subheader.create());
                        editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)));
                        editor.view.focus();
                    };
                    return button;
                }, { key: 'add-subheader', stopEvent: () => true })]);
            },
        } })];
    },
    addKeyboardShortcuts() {
        const leave = () => {
            const { $from } = this.editor.state.selection;
            if ($from.parent.type.name !== 'subheader') return false;
            const after = $from.after();
            const chain = this.editor.chain();
            if (!$from.doc.nodeAt(after)) chain.insertContentAt(after, { type: 'paragraph' });
            chain.setTextSelection(after + 1);
            if (!$from.parent.content.size) chain.deleteRange({ from: $from.before(), to: after });
            return chain.run();
        };
        return { Enter: leave, 'Shift-Enter': leave };
    },
});

export function editorExtensions(options: {
    file: (href: string) => string;
    openLink: (href: string) => boolean;
    selectionMarkdown: (editor: Editor) => string;
    notes: (query: string) => NoteLink[];
    showCommands: (state: MenuState<Command>) => void;
    showLinks: (state: MenuState<NoteLink>) => void;
    rehighlight: () => void;
    upload: (file: File) => Promise<{ src: string; name: string; image: boolean }>;
    exists: (href: string) => boolean | undefined;
}) {
    return [
        ...shared.filter(e => !['codeBlock', 'image', 'starterKit', 'table'].includes(e.name)),
        LightTable(shared.find(e => e.name === 'table')!),
        starterKit({ heading: false }),
        AnchoredHeading,
        MarkdownKeys,
        TitleSlot,
        codeBlock(options.rehighlight),
        image(options.file),
        Find,
        Anchors(options.exists),
        CopyMarkdown(options.selectionMarkdown),
        Uploads(options.upload),
        suggestion<Command>('slash', '/', query => {
            const q = query.toLowerCase();
            return commands.filter(c => !q || `${c.title} ${c.keywords}`.toLowerCase().includes(q)).slice(0, 12);
        }, (editor, range, item) => {
            editor.chain().focus().deleteRange(range).run();
            item.run(editor);
        }, options.showCommands),
        suggestion<NoteLink>('noteLink', '[[', query => options.notes(query).slice(0, 8), (editor, range, item) => {
            // One step: replace `[[query` with the linked name and a space.
            const { schema, tr } = editor.state;
            const link = schema.text(item.name, [schema.marks.link.create({ href: item.href })]);
            tr.replaceWith(range.from, range.to, [link, schema.text(' ')]);
            editor.view.dispatch(tr.scrollIntoView());
            editor.commands.focus();
        }, options.showLinks),
        Extension.create({
            name: 'internalLinks',
            // Table selection also handles clicks. Run links first so anchors
            // in table cells cannot fall through to raw `.md` navigation.
            priority: 1_000,
            addProseMirrorPlugins: () => [
                new Plugin({
                    props: {
                        // Read-only views still get the browser's native link click.
                        handleDOMEvents: {
                            click(_view, event) {
                                const anchor = (event.target as HTMLElement).closest('a');
                                const href = anchor?.getAttribute('href');
                                if (!href || anchor?.hasAttribute('download') || event.button !== 0 || !options.openLink(href)) return false;
                                event.preventDefault();
                                return true;
                            },
                        },
                        handleClick(_view, _pos, event) {
                            const anchor = (event.target as HTMLElement).closest('a');
                            const href = anchor?.getAttribute('href');
                            if (!href || anchor?.hasAttribute('download') || event.button !== 0) return false;
                            if (options.openLink(href)) { event.preventDefault(); return true; }
                            if (/^https?:/i.test(href)) { event.preventDefault(); window.open(href, '_blank', 'noopener'); return true; }
                            return false;
                        },
                    },
                }),
            ],
        }),
    ];
}
