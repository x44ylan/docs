import { useEffect, useState } from 'react';
import { api } from '../api.ts';

// Keep old responses out of the list, including when a dialog closes mid-search.
export function useSearch<T>(path: string | null): { items: T[]; pending?: boolean; failed?: boolean } {
    const [result, setResult] = useState<{ path: string; items: T[]; failed?: boolean }>();
    useEffect(() => {
        if (!path) return setResult(undefined);
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
            try {
                const items = await api<T[]>(path, { quiet: true, signal });
                if (!signal.aborted) setResult({ path, items });
            } catch {
                if (!signal.aborted) setResult({ path, items: [], failed: true });
            }
        }, 120);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [path]);
    return result?.path === path ? result : { items: [], pending: !!path };
}
