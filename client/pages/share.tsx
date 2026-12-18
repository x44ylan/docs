// Public read-only link: the vault's notes as rendered HTML, no editing.
import { IconChevronRight, IconFileText, IconFolder, IconLayoutSidebar, IconListDetails, IconMoon, IconSun } from '@tabler/icons-react';
import DOMPurify from 'dompurify';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import type { TreeNode } from '../api.ts';
import { NoteNavigation } from '../components/note-navigation.tsx';
import { Contents, PageOutline, type Heading } from '../components/contents.tsx';
import { Header, DocIcon } from '../components/header.tsx';
import { buildTree, resolve } from '../tree.ts';
import { createLazyLowlight } from '../editor/lowlight.ts';
import type { RootContent } from 'hast';
import { title, useTheme } from '../theme.ts';
import { cn, IconButton, Popover, PopoverContent, PopoverTrigger } from '../ui.tsx';

type Shared = { name: string; nodes: Pick<TreeNode, 'id' | 'parent_id' | 'name' | 'kind' | 'reading_position'>[]; note: { id: number; name: string; path: string; html: string } | null };

// Lowlight emits text and nested token spans. Keep code samples literal.
function appendTokens(parent: Element, tokens: RootContent[]) {
    for (const token of tokens) {
        if (token.type === 'text') parent.append(token.value);
        if (token.type !== 'element') continue;
        const span = parent.ownerDocument.createElement('span');
        if (Array.isArray(token.properties.className)) span.className = token.properties.className.join(' ');
        appendTokens(span, token.children);
        parent.append(span);
    }
}

export function Share() {
    const token = useParams().token!;
    const [params, setParams] = useSearchParams();
    const [data, setData] = useState<Shared>();
    const [error, setError] = useState('');
    const [sidebar, setSidebar] = useState(() => matchMedia('(min-width: 1024px)').matches);
    const [width, setWidth] = useState(256);
    const drag = useRef<{ pointer: number; offset: number } | null>(null);
    const resize = (next: number) => setWidth(Math.max(180, Math.min(480, next)));
    const { dark, toggle } = useTheme();
    const [grammarVersion, setGrammarVersion] = useState(0);
    const [highlighter] = useState(() => createLazyLowlight(() => setGrammarVersion(version => version + 1)));
    const main = useRef<HTMLElement>(null);
    const [contentsOpen, setContentsOpen] = useState(false);
    const file = params.get('file');

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        setError('');
        const query = file !== null ? `?file=${encodeURIComponent(file)}` : '';
        void fetch(`/share/${token}${query}`, { signal, headers: { Accept: 'application/json' } }).then(async response => {
            const body = await response.json();
            if (signal.aborted) return;
            if (!response.ok) return setError(body.error ?? 'This link is no longer available.');
            setData(body);
            title(body.note?.name ?? body.name);
            main.current?.scrollTo(0, 0);
        }).catch(() => {
            if (!signal.aborted) setError('Could not load this shared document. Please refresh to try again.');
        });
        return () => controller.abort();
    }, [token, file]);

    const tree = useMemo(() => buildTree((data?.nodes ?? []).map(n => ({ ...n, vault_id: 0, ext: null, updated_at: '' }))), [data]);
    const { html, headings, diagrams } = useMemo(() => {
        const headings: Heading[] = [];
        const diagrams: string[] = [];
        if (!data?.note) return { html: '', headings, diagrams };
        const doc = new DOMParser().parseFromString(DOMPurify.sanitize(data.note.html), 'text/html');
        doc.querySelectorAll('img').forEach(img => {
            const src = img.getAttribute('src') ?? '';
            if (!/^(https?:|data:)/.test(src)) img.src = `/share/${token}/files?from=${data.note!.id}&path=${encodeURIComponent(src)}`;
        });
        for (const code of doc.querySelectorAll('pre > code')) {
            const language = [...code.classList].find(name => name.startsWith('language-'))?.slice(9);
            const source = code.textContent;
            if (language?.toLowerCase() === 'mermaid') {
                const holder = doc.createElement('div');
                holder.className = 'not-prose my-4 min-w-0';
                holder.dataset.mermaidIndex = String(diagrams.push(source) - 1);
                code.parentElement!.replaceWith(holder);
                continue;
            }
            const tokens = language && highlighter.registered(language)
                ? highlighter.highlight(language, source)
                : highlighter.highlightAuto(source);
            code.replaceChildren();
            appendTokens(code, tokens.children);
        }
        doc.querySelectorAll('input').forEach(input => input.setAttribute('disabled', ''));
        for (const element of doc.querySelectorAll('h1, h2, h3')) {
            const text = element.textContent.trim();
            if (!text) continue;
            element.id = `shared-section-${headings.length + 1}`;
            headings.push({ id: element.id, text, level: Number(element.tagName.slice(1)) });
        }
        return { html: doc.body.innerHTML, headings, diagrams };
    }, [data, token, highlighter, grammarVersion]);

    useEffect(() => {
        if (!diagrams.length) return;
        let alive = true;
        const mounted: { unmount: () => void }[] = [];
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                const holder = entry.target as HTMLElement;
                const source = diagrams[Number(holder.dataset.mermaidIndex)];
                void import('../editor/previews.tsx').then(({ mountPreview }) => {
                    if (!alive || !holder.isConnected) return;
                    const preview = mountPreview(holder);
                    mounted.push(preview);
                    preview.render('mermaid', source, () => undefined);
                });
            }
        }, { root: main.current, rootMargin: '600px 0px' });
        main.current?.querySelectorAll('article [data-mermaid-index]').forEach(holder => {
            (holder as HTMLElement).style.minHeight = '240px';
            observer.observe(holder);
        });
        return () => { alive = false; observer.disconnect(); mounted.forEach(preview => preview.unmount()); };
    }, [html, diagrams]);

    if (error) return <div className="flex h-dvh items-center justify-center p-6 text-sm text-muted-foreground">{error}</div>;
    return (
        <div className="flex h-dvh flex-col">
            <Header
                brand={<span className="inline-flex size-9 shrink-0 items-center justify-center"><DocIcon /></span>}
                lead={<IconButton label="Toggle notes" className="max-sm:hidden" onClick={() => setSidebar(s => !s)}><IconLayoutSidebar /></IconButton>}
                crumbs={!data ? [] : data.note && data.note.name !== data.name ? [{ label: data.name }, { label: data.note.name }] : [{ label: data.name }]}
                actions={headings.length >= 2 && (
                    <Popover open={contentsOpen} onOpenChange={setContentsOpen}>
                        <PopoverTrigger asChild><IconButton label="Contents" className="xl:hidden"><IconListDetails /></IconButton></PopoverTrigger>
                        <PopoverContent>
                            <Contents headings={headings} onJump={id => {
                                setContentsOpen(false);
                                document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }} />
                        </PopoverContent>
                    </Popover>
                )}
                account={<IconButton label={dark ? 'Light mode' : 'Dark mode'} onClick={toggle}>{dark ? <IconSun /> : <IconMoon />}</IconButton>}
                onTitle={innerWidth < 640 ? () => setSidebar(s => !s) : undefined}
            />
            <div className="flex min-h-0 flex-1">
                {sidebar && data && (
                    <aside style={{ width }} className="relative shrink-0 border-r bg-popover max-lg:absolute max-lg:top-14 max-lg:bottom-0 max-lg:left-0 max-lg:z-30 max-lg:w-[80%]! max-lg:max-w-[300px]">
                        <div className="h-full overflow-y-auto p-2">
                            <Branch tree={tree} parent={null} depth={0} selected={data.note?.id} open={id => { setParams({ file: String(id) }); if (innerWidth < 1024) setSidebar(false); }} />
                        </div>
                        <div
                            role="separator" aria-label="Resize notes sidebar" aria-orientation="vertical" tabIndex={0}
                            aria-valuemin={180} aria-valuemax={480} aria-valuenow={width}
                            className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none select-none hover:bg-muted-foreground/30 focus-visible:bg-muted-foreground/30 max-lg:hidden"
                            onPointerDown={e => {
                                if (e.button !== 0 || !e.isPrimary) return;
                                e.preventDefault();
                                e.currentTarget.setPointerCapture(e.pointerId);
                                drag.current = { pointer: e.pointerId, offset: width - e.clientX };
                            }}
                            onPointerMove={e => {
                                if (drag.current?.pointer === e.pointerId) resize(e.clientX + drag.current.offset);
                            }}
                            onLostPointerCapture={() => { drag.current = null; }}
                            onDoubleClick={() => setWidth(256)}
                            onKeyDown={e => {
                                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                                e.preventDefault();
                                resize(width + (e.key === 'ArrowLeft' ? -16 : 16));
                            }}
                        />
                    </aside>
                )}
                <main ref={main} className="page-scroll min-w-0 flex-1 overflow-y-auto">
                    <div className="mx-auto flex min-h-full w-full">
                        <div className="min-w-0 flex-1">
                            <div className="mx-auto max-w-[46rem] px-4 pt-6 sm:px-8 sm:pt-10">
                                {data?.note && <NoteNavigation tree={tree} id={data.note.id} />}
                                {data && !data.note && (
                                    <div role="status" className="text-sm text-muted-foreground">
                                        {file === null ? 'There are no notes to display.' : 'This note could not be found.'}
                                        {file !== null && <button type="button" className="ml-2 underline" onClick={() => setParams({})}>Open shared home</button>}
                                    </div>
                                )}
                                <article
                                    className="note prose prose-neutral dark:prose-invert max-w-none pb-24"
                                    onClick={event => {
                                        const href = (event.target as HTMLElement).closest('a')?.getAttribute('href');
                                        if (!href || !data?.note) return;
                                        const target = resolve(tree, data.note.id, href);
                                        if (target?.kind === 'note') { event.preventDefault(); setParams({ file: String(target.id) }); }
                                        else if (/^https?:/i.test(href)) { event.preventDefault(); window.open(href, '_blank', 'noopener'); }
                                    }}
                                    dangerouslySetInnerHTML={{ __html: html }}
                                />
                            </div>
                        </div>
                        {headings.length >= 2 && <PageOutline headings={headings} />}
                    </div>
                </main>
            </div>
        </div>
    );
}

function Branch({ tree, parent, depth, selected, open }: { tree: ReturnType<typeof buildTree>; parent: number | null; depth: number; selected?: number; open: (id: number) => void }) {
    const [expanded, setExpanded] = useState<Set<number>>(new Set());
    useEffect(() => {
        if (selected === undefined) return;
        const ancestor = tree.children.get(parent)?.find(node => isAncestor(tree, node.id, selected));
        if (ancestor) setExpanded(previous => new Set(previous).add(ancestor.id));
    }, [tree, parent, selected]);
    return (
        <ul>
            {(tree.children.get(parent) ?? []).filter(n => n.kind !== 'file').map(node => {
                const kids = !!tree.children.get(node.id)?.length;
                const isOpen = expanded.has(node.id);
                const toggle = () => setExpanded(previous => {
                    const next = new Set(previous);
                    if (next.has(node.id)) next.delete(node.id);
                    else next.add(node.id);
                    return next;
                });
                return (
                    <li key={node.id}>
                        <div style={{ paddingLeft: depth * 14 }} className={cn('flex min-h-11 items-center rounded-md text-sm sm:min-h-8', selected === node.id ? 'bg-selected text-selected-foreground' : 'text-muted-foreground hover:bg-accent')}>
                            {kids ? (
                                <button type="button" aria-label={isOpen ? 'Collapse' : 'Expand'} aria-expanded={isOpen} className="flex h-8 w-6 items-center justify-center" onClick={toggle}>
                                    <IconChevronRight className={cn('size-3.5', isOpen && 'rotate-90')} />
                                </button>
                            ) : <span className="w-6" />}
                            <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" disabled={node.kind === 'folder' && !kids} aria-expanded={node.kind === 'folder' && kids ? isOpen : undefined} onClick={node.kind === 'folder' ? toggle : () => open(node.id)}>
                                {node.kind === 'folder' ? <IconFolder className="size-3.5 shrink-0" /> : <IconFileText className="size-3.5 shrink-0" />}
                                <span className="truncate">{node.name}</span>
                            </button>
                        </div>
                        {kids && isOpen && <Branch tree={tree} parent={node.id} depth={depth + 1} selected={selected} open={open} />}
                    </li>
                );
            })}
        </ul>
    );
}

function isAncestor(tree: ReturnType<typeof buildTree>, id: number, of: number) {
    for (let node = tree.nodes.get(of); node?.parent_id; node = tree.nodes.get(node.parent_id)) if (node.parent_id === id) return true;
    return false;
}
