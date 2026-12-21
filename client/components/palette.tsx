// Cmd/Ctrl+K: jump to any note or vault, or run an action.
import { Dialog as D } from 'radix-ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type Home, type HomeNote } from '../api.ts';
import { Path } from './directory.tsx';
import { useSearch } from './use-search.ts';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '../ui.tsx';

export type Action = { label: string; icon: React.ReactNode; run: () => void };
type Result = HomeNote & { snippet: string };

export function Palette({ open, onOpenChange, onNavigate, actions = [], vaultId, vaultsOnly = false, notesOnly = false }: {
    open: boolean; onOpenChange: (open: boolean) => void; onNavigate: (vault: number, note?: number) => void;
    actions?: Action[]; vaultId?: number; vaultsOnly?: boolean; notesOnly?: boolean;
}) {
    const panel = useRef<HTMLDivElement>(null);
    const [query, setQuery] = useState('');
    const search = useSearch<Result>(open && !vaultsOnly && query.trim() ? `/search?paths=1&q=${encodeURIComponent(query.trim().replace(/\.md$/i, ''))}` : null);
    const [vaults, setVaults] = useState<Home['vaults']>([]);
    const [vaultError, setVaultError] = useState(false);
    useEffect(() => {
        if (!open) return setQuery('');
        if (notesOnly) return;
        let active = true;
        setVaultError(false);
        void api<Pick<Home, 'vaults'>>('/home', { quiet: true }).then(home => { if (active) setVaults(home.vaults); }).catch(() => { if (active) setVaultError(true); });
        return () => { active = false; };
    }, [open, notesOnly]);
    // Some phone keyboards shrink only the visual viewport, leaving dvh unchanged.
    useLayoutEffect(() => {
        const viewport = window.visualViewport;
        if (!open || !viewport) return;
        const fit = () => {
            panel.current?.style.setProperty('--available', `${viewport.height}px`);
            panel.current?.style.setProperty('--offset', `${viewport.offsetTop}px`);
        };
        fit();
        viewport.addEventListener('resize', fit);
        viewport.addEventListener('scroll', fit);
        return () => {
            viewport.removeEventListener('resize', fit);
            viewport.removeEventListener('scroll', fit);
        };
    }, [open]);
    const go = (vault: number, note?: number) => { onOpenChange(false); onNavigate(vault, note); };
    const sorted = [...search.items].sort((a, b) => Number(b.vault_id === vaultId) - Number(a.vault_id === vaultId));
    return (
        <D.Root open={open} onOpenChange={onOpenChange}>
            <D.Portal>
                <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
                <D.Content ref={panel} aria-describedby={undefined} className="docs-ui fixed top-[var(--offset,0px)] left-1/2 z-50 w-full max-w-xl -translate-x-1/2 overflow-hidden border-b bg-popover shadow-sm outline-none sm:w-[calc(100vw-1rem)] sm:rounded-md sm:border sm:pointer-fine:top-[12vh]">
                    <D.Title className="sr-only">{vaultsOnly ? 'Switch vault' : 'Search'}</D.Title>
                    <Command shouldFilter={false} loop className="max-h-[calc(var(--available,100dvh)-2px)] sm:pointer-fine:max-h-[85dvh]">
                        <div className="flex h-14 shrink-0 items-center gap-3 px-5 sm:pointer-fine:h-11 sm:pointer-fine:px-3">
                            <CommandInput autoFocus enterKeyHint="search" autoCorrect="off" autoCapitalize="none" spellCheck={false} placeholder={vaultsOnly ? 'Find a vault' : 'Search notes'} value={query} onValueChange={setQuery} className="min-w-0 flex-1 border-0 px-0" />
                            <D.Close className="h-11 text-muted-foreground lg:pointer-fine:hidden">Cancel</D.Close>
                        </div>
                        <CommandList className={`min-h-0 overscroll-contain border-t ${notesOnly && !query.trim() ? 'hidden' : ''}`}>
                            {query.trim() && <CommandEmpty>{search.pending ? 'Searching…' : search.failed ? 'Could not search notes. Try again.' : 'No results'}</CommandEmpty>}
                            {!vaultsOnly && !!sorted.length && (
                                <CommandGroup heading={notesOnly ? undefined : 'Notes'}>
                                    {sorted.map(result => (
                                        <CommandItem key={result.id} value={`note-${result.id}`} className={notesOnly ? 'min-h-11 px-4 pointer-coarse:data-[selected=true]:bg-transparent' : undefined} onSelect={() => go(result.vault_id, result.id)}>
                                            <span className="flex min-w-0 flex-col py-1">
                                                <span className="truncate"><Path value={result.vault + result.path} /></span>
                                                {result.snippet && <span className="truncate text-xs text-muted-foreground">{result.snippet}</span>}
                                            </span>
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            )}
                            {!vaultsOnly && !notesOnly && !query && !!actions.length && (
                                <CommandGroup heading="Actions">
                                    {actions.map(action => (
                                        <CommandItem key={action.label} onSelect={() => { onOpenChange(false); action.run(); }}>{action.icon}{action.label}</CommandItem>
                                    ))}
                                </CommandGroup>
                            )}
                            {!notesOnly && vaultError && <p role="status" className="px-3 py-2 text-sm text-muted-foreground">Could not refresh vaults. Close and reopen to retry.</p>}
                            {!notesOnly && <CommandGroup heading="Vaults">
                                {vaults.filter(v => v.name.toLowerCase().includes(query.trim().toLowerCase())).map(vault => (
                                    <CommandItem key={vault.id} value={`vault-${vault.id}`} onSelect={() => vaultsOnly && vault.id === vaultId ? onOpenChange(false) : go(vault.id)}>
                                        <span className="min-w-0 truncate">{vault.name}<span aria-hidden="true" className="text-[var(--link)]">/</span></span>
                                        {vaultsOnly && vault.id === vaultId && <span className="ml-auto text-muted-foreground">Current</span>}
                                    </CommandItem>
                                ))}
                            </CommandGroup>}
                        </CommandList>
                    </Command>
                </D.Content>
            </D.Portal>
        </D.Root>
    );
}
