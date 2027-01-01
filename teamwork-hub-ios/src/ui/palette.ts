/**
 * Colours for light and dark mode. Plain data, so a test can check every text and background
 * pair against the WCAG contrast ratios (see `tests/palette.test.ts`).
 */
export interface Palette {
  background: string;
  text: string;
  secondaryText: string;
  /** The filled button. */
  primary: string;
  onPrimary: string;
  /** The outlined button: its label and border, on `background`. */
  outline: string;
  /** "Disconnect". */
  danger: string;
  /** A notice that needs the person's attention. */
  attentionBackground: string;
  attentionText: string;
  attentionBorder: string;
  /** A plain grouped block. */
  cardBackground: string;
  fieldBackground: string;
  fieldBorder: string;
  error: string;
}

export const LIGHT: Palette = {
  background: '#FFFFFF',
  text: '#111827',
  secondaryText: '#374151',
  primary: '#1D4ED8',
  onPrimary: '#FFFFFF',
  outline: '#1D4ED8',
  danger: '#B91C1C',
  attentionBackground: '#FEF3C7',
  attentionText: '#5F2B0A',
  attentionBorder: '#92400E',
  cardBackground: '#F3F4F6',
  fieldBackground: '#FFFFFF',
  fieldBorder: '#4B5563',
  error: '#B91C1C',
};

export const DARK: Palette = {
  background: '#0B1220',
  text: '#F9FAFB',
  secondaryText: '#D1D5DB',
  primary: '#93C5FD',
  onPrimary: '#0B1220',
  outline: '#93C5FD',
  danger: '#FCA5A5',
  attentionBackground: '#3B2A05',
  attentionText: '#FDE68A',
  attentionBorder: '#FCD34D',
  cardBackground: '#1F2937',
  fieldBackground: '#111827',
  fieldBorder: '#9CA3AF',
  error: '#FCA5A5',
};

/** WCAG 2 relative luminance of `#RRGGBB`. */
export function luminance(hex: string): number {
  const channel = (at: number) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2 contrast ratio between two `#RRGGBB` colours, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}
