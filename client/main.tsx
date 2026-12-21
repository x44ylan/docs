import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, redirect, RouterProvider } from 'react-router';
import { Toaster } from 'sonner';
import './app.css';
import { api, type Note, type VaultResponse } from './api.ts';
import { Home } from './pages/home.tsx';
import { useTheme } from './theme.ts';

// A tab opened before a deploy asks for code files that no longer exist.
// Reload once to pick up the new version instead of showing a blank page.
function load<T>(importer: () => Promise<T>): Promise<T> {
    return importer().catch(error => {
        const key = 'docs-reloaded';
        if (!sessionStorage.getItem(key)) {
            sessionStorage.setItem(key, String(Date.now()));
            location.reload();
            return new Promise<T>(() => {});
        }
        throw error;
    });
}
addEventListener('vite:preloadError', event => { event.preventDefault(); void load(() => Promise.reject(new Error('stale'))); });
setTimeout(() => sessionStorage.removeItem('docs-reloaded'), 10_000);

// Home paints from the small entry bundle; the editor and share page load on demand.
const Share = lazy(() => load(() => import('./pages/share.tsx')).then(m => ({ default: m.Share })));
const page = (element: React.ReactNode) => <Suspense fallback={<div className="h-14" />}>{element}</Suspense>;

const router = createBrowserRouter([
    { path: '/', element: <Home /> },
    { path: '/vaults', element: <Home /> },
    // Keep the current page until the tree, first note and editor code are ready.
    // In-vault note switches still use the editor's own cache.
    {
        path: '/vaults/:vault',
        lazy: { Component: () => load(() => import('./pages/vault.tsx')).then(m => m.VaultPage) },
        shouldRevalidate: ({ currentParams, nextParams }) => currentParams.vault !== nextParams.vault,
        loader: async ({ params, request }) => {
            const path = `/vaults/${Number(params.vault)}`;
            const file = Number(new URL(request.url).searchParams.get('file'));
            const { signal } = request;
            try {
                if (!file) return await api<VaultResponse>(`${path}?open`, { signal });
                const [vault, note] = await Promise.all([
                    api<VaultResponse>(path, { signal }),
                    api<Note>(`${path}/nodes/${file}`, { signal, quiet: true }).catch(() => undefined),
                ]);
                if (note?.kind !== 'note') return redirect(path);
                return { ...vault, open: note };
            } catch { return redirect('/'); }
        },
    },
    { path: '/share/:token', element: page(<Share />) },
    { path: '*', element: <Home /> },
]);

// Start fetching the editor while the user is still on home.
// Safari has no requestIdleCallback (a bare reference throws), so fall back.
const idle = (globalThis as { requestIdleCallback?: (fn: () => void) => void }).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 1500));
idle(() => void import('./pages/vault.tsx').catch(() => undefined));

function App() {
    const { dark } = useTheme();
    return (
        <>
            <RouterProvider router={router} />
            <Toaster theme={dark ? 'dark' : 'light'} position="bottom-right" toastOptions={{ className: 'text-sm' }} />
        </>
    );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
