export const PAPER_NOTE_LIMIT = 50;

export function paperNoteLength(text: string): number {
  return Array.from(text.trim()).length;
}
