import type { NodeViewRendererProps } from '@tiptap/core';

// The same native download link works on the editor and the public share page.
export function imageFrame(img: HTMLImageElement, path?: string) {
    const wrapper = img.ownerDocument.createElement('span');
    wrapper.className = 'note-image';
    img.replaceWith(wrapper);
    wrapper.append(img);
    if (!path) return wrapper;
    const download = img.ownerDocument.createElement('a');
    download.href = img.getAttribute('src')!;
    let name = path.split('/').pop() || 'image';
    try { name = decodeURIComponent(name); } catch { /* Literal filename. */ }
    download.download = name;
    download.title = 'Download image';
    download.setAttribute('aria-label', download.title);
    download.draggable = false;
    download.innerHTML = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3M12 3v12m-4-4 4 4 4-4"/></svg>';
    wrapper.append(download);
    return wrapper;
}

export function resizeHandle(img: HTMLImageElement, { editor, getPos }: NodeViewRendererProps) {
    const grip = document.createElement('button');
    grip.type = 'button';
    grip.className = 'image-resize';
    grip.setAttribute('aria-label', 'Resize image');
    grip.title = 'Drag or use arrow keys to resize. Double-click to reset.';
    const clamp = (width: number) => Math.max(32, Math.min(Math.round(width), img.parentElement!.parentElement!.clientWidth));
    const save = (width: number | null) => {
        if (!editor.isEditable || editor.isDestroyed) return;
        const pos = getPos();
        if (pos == null) return;
        const { doc, tr } = editor.state;
        const node = doc.nodeAt(pos);
        if (node?.type.name !== 'image') return;
        editor.view.dispatch(tr.setNodeMarkup(pos, undefined, { ...node.attrs, width, height: null }));
    };

    // Preview locally while dragging. Only the final width goes to history and collaborators.
    let drag: { x: number; width: number; id: number } | undefined;
    grip.onpointerdown = event => {
        if (!editor.isEditable || event.button !== 0 || drag) return;
        event.preventDefault();
        drag = { x: event.clientX, width: img.width, id: event.pointerId };
        grip.setPointerCapture(event.pointerId);
    };
    grip.onpointermove = event => {
        if (drag?.id !== event.pointerId) return;
        img.style.width = `${clamp(drag.width + event.clientX - drag.x)}px`;
    };
    grip.onpointerup = event => {
        if (drag?.id !== event.pointerId) return;
        const width = clamp(drag.width + event.clientX - drag.x);
        const changed = width !== drag.width;
        drag = undefined;
        img.style.removeProperty('width');
        if (changed) save(width);
    };
    grip.onlostpointercapture = () => {
        drag = undefined;
        img.style.removeProperty('width');
    };
    grip.ondblclick = () => save(null);
    grip.onkeydown = event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        save(clamp(img.width + (event.key === 'ArrowLeft' ? -16 : 16)));
    };
    return grip;
}
