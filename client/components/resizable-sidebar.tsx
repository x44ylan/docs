import { useRef, useState, type ComponentProps } from 'react';
import { cn } from '../ui.tsx';

type Props = ComponentProps<'aside'> & { side: 'left' | 'right'; initial: number };

export function ResizableSidebar({ side, initial, children, className, ...props }: Props) {
    const left = side === 'left';
    const direction = left ? 1 : -1;
    const key = `docs:sidebar:${side}`;
    const min = 180;
    const max = left ? 480 : 400;
    const clamp = (n: number) => Math.round(Math.max(min, Math.min(max, n)));
    const [width, setWidth] = useState(() => {
        try { return clamp(Number(localStorage.getItem(key)) || initial); } catch { return initial; }
    });
    const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
    const save = (next: number) => {
        const value = clamp(next);
        setWidth(value);
        try { localStorage.setItem(key, String(value)); } catch { /* Storage disabled. */ }
    };

    return (
        <aside {...props} style={{ width }} className={cn('shrink-0 print:hidden', className)}>
            {children}
            <div
                role="separator" aria-label={left ? 'Resize notes sidebar' : 'Resize outline'} aria-orientation="vertical"
                aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={`${width} pixels`} tabIndex={0}
                title="Drag to resize · Double-click to reset"
                className={cn('absolute inset-y-0 z-10 flex w-3 cursor-col-resize touch-none items-center justify-center select-none max-lg:hidden',
                    'after:h-full after:w-0.5 hover:after:bg-muted-foreground/40 focus-visible:after:bg-muted-foreground active:after:bg-muted-foreground',
                    left ? '-right-1.5' : '-left-1.5')}
                onPointerDown={e => {
                    if (e.button !== 0 || !e.isPrimary) return;
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    drag.current = { pointer: e.pointerId, x: e.clientX, width };
                }}
                onPointerMove={e => {
                    const start = drag.current;
                    if (start?.pointer === e.pointerId) setWidth(clamp(start.width + direction * (e.clientX - start.x)));
                }}
                onPointerUp={e => {
                    const start = drag.current;
                    if (start?.pointer !== e.pointerId) return;
                    save(start.width + direction * (e.clientX - start.x));
                    drag.current = null;
                }}
                onLostPointerCapture={e => {
                    if (drag.current?.pointer !== e.pointerId) return;
                    setWidth(drag.current.width);
                    drag.current = null;
                }}
                onDoubleClick={() => save(initial)}
                onKeyDown={e => {
                    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                    e.preventDefault();
                    save(width + direction * (e.key === 'ArrowLeft' ? -16 : 16));
                }}
            />
        </aside>
    );
}
