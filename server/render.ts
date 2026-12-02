import { extensions, markdown } from '../shared/schema.ts';

export async function renderMarkdown(source: string) {
    // Only share previews and the preview_note tool need a server-side DOM.
    const { generateHTML } = await import('@tiptap/html/server');
    return generateHTML(markdown.parse(source), extensions);
}
