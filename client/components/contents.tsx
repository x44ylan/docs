import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useRef, useState } from 'react';
import { cn } from '../ui.tsx';
import { ResizableSidebar } from './resizable-sidebar.tsx';

export type Heading = { id: string; text: string; level: number };

export function Contents({ headings, onJump, inline = false }: { headings: Heading[]; onJump: (id: string) => void; inline?: boolean }) {
    const [active, setActive] = useState('');
    const list = useRef<HTMLUListElement>(null);
    const large = headings.length > 200;
    const virtual = useVirtualizer({
        enabled: large, count: headings.length, getScrollElement: () => list.current?.parentElement ?? null,
        estimateSize: () => 32, overscan: 10,
    });
    useEffect(() => {
        const elements = headings.map(h => document.getElementById(h.id)).filter((e): e is HTMLElement => !!e);
        const root = elements[0]?.closest('main');
        if (!root || !elements.length) return;
        let frame = 0;
        const update = () => {
            frame = 0;
            const top = root.getBoundingClientRect().top + 32;
            // Headings are in document order. Avoid measuring every section on each scroll.
            let lo = 0, hi = elements.length;
            while (lo + 1 < hi) {
                const mid = (lo + hi) >>> 1;
                if (elements[mid].getBoundingClientRect().top <= top) lo = mid;
                else hi = mid;
            }
            const atEnd = root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
            setActive(elements[atEnd ? elements.length - 1 : lo].id);
        };
        const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
        update();
        root.addEventListener('scroll', schedule, { passive: true });
        const resize = new ResizeObserver(schedule);
        resize.observe(root);
        if (root.firstElementChild) resize.observe(root.firstElementChild);
        return () => { root.removeEventListener('scroll', schedule); resize.disconnect(); cancelAnimationFrame(frame); };
    }, [headings]);
    const rows = large ? virtual.getVirtualItems() : headings.map((_, index) => ({ index, start: 0 }));
    const contents = (
        <ul ref={list} aria-label="Contents" className={cn('relative w-full', inline && 'border-l')} style={large ? { height: virtual.getTotalSize() } : undefined}>
            {rows.map(({ index, start }) => {
                const h = headings[index];
                return <li key={h.id} data-index={index} ref={large ? virtual.measureElement : undefined}
                    aria-setsize={headings.length} aria-posinset={index + 1}
                    style={large ? { position: 'absolute', width: '100%', top: start } : undefined}>
                    <button type="button" aria-current={active === h.id ? 'location' : undefined} title={h.text} onClick={() => onJump(h.id)} style={{ paddingLeft: (inline ? 16 : 8) + (h.level - 1) * 12 }} className={cn('flex min-h-9 w-full items-center border-l-2 py-1 pr-2 text-left text-sm hover:text-foreground sm:min-h-8', inline && '-ml-px', active === h.id ? 'border-primary font-semibold text-foreground' : 'border-transparent text-muted-foreground')}>
                        <span className="min-w-0 break-words">{h.text}</span>
                    </button>
                </li>;
            })}
        </ul>
    );
    return inline ? contents : <div className="max-h-[60dvh] w-full overflow-y-auto">{contents}</div>;
}

export function PageOutline({ headings }: { headings: Heading[] }) {
    return (
        <ResizableSidebar side="right" initial={232} className="sticky top-0 mr-10 hidden h-[calc(100dvh-3.5rem)] self-start xl:block">
            <nav aria-label="On this page" className="page-outline max-h-full overflow-y-auto overscroll-contain pr-6 pt-10 pb-6">
                <h2 className="mb-3 pl-4 text-sm font-semibold">On this page</h2>
                <Contents headings={headings} inline onJump={id => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })} />
            </nav>
        </ResizableSidebar>
    );
}
