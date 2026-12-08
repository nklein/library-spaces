/**
 * A short note shown for a moment at the bottom of the window (by the layout): what ⌘Z did, or
 * that it can undo something.
 */

export const note = $state({ text: '' });

let timer: ReturnType<typeof setTimeout> | undefined;
export function showNote(text: string, ms = 4000) {
	note.text = text;
	clearTimeout(timer);
	timer = setTimeout(() => (note.text = ''), ms);
}
