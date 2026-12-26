import { describe, expect, it } from 'vitest';
import { contrast, DARK, LIGHT, type Palette } from '../src/ui/palette';

describe('contrast', () => {
  it('measures black on white as 21 and a colour on itself as 1', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrast('#1D4ED8', '#1D4ED8')).toBeCloseTo(1, 5);
  });

  const textPairs = (p: Palette): [string, string, string][] => [
    ['text on background', p.text, p.background],
    ['secondary text on background', p.secondaryText, p.background],
    ['text on card', p.text, p.cardBackground],
    ['secondary text on card', p.secondaryText, p.cardBackground],
    ['label on filled button', p.onPrimary, p.primary],
    ['outlined button label', p.outline, p.background],
    ['disconnect label', p.danger, p.background],
    ['attention text', p.attentionText, p.attentionBackground],
    ['text in a field', p.text, p.fieldBackground],
    ['error text', p.error, p.background],
  ];
  const shapePairs = (p: Palette): [string, string, string][] => [
    ['field border', p.fieldBorder, p.background],
    ['filled button against the page', p.primary, p.background],
    ['attention border', p.attentionBorder, p.background],
  ];

  describe.each([
    ['light', LIGHT],
    ['dark', DARK],
  ] as const)('%s mode', (_name, palette) => {
    it.each(textPairs(palette))('%s is at least 4.5 to 1 (WCAG AA for text)', (_what, front, back) => {
      expect(contrast(front, back)).toBeGreaterThanOrEqual(4.5);
    });
    it.each(shapePairs(palette))('%s is at least 3 to 1 (WCAG AA for shapes)', (_what, front, back) => {
      expect(contrast(front, back)).toBeGreaterThanOrEqual(3);
    });
    it('keeps body text at 7 to 1 or better (WCAG AAA)', () => {
      expect(contrast(palette.text, palette.background)).toBeGreaterThanOrEqual(7);
      expect(contrast(palette.secondaryText, palette.background)).toBeGreaterThanOrEqual(7);
    });
  });
});
