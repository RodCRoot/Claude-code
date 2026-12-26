/** Control characters become spaces (as the Hub does), then the ends are trimmed. */
export function cleanText(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out.trim();
}

/**
 * Cut to at most `maxLength` UTF-16 units (how the Hub counts) without splitting a character
 * in two, then trim.
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > maxLength) break;
    out += ch;
  }
  return out.trim();
}
