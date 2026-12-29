import { describe, expect, it } from 'vitest';
import { formatCardDisplay } from './cards';

describe('formatCardDisplay', () => {
  it('formats standard 2-char card codes with T for ten', () => {
    expect(formatCardDisplay('As')).toMatchObject({ label: 'A♠', isRed: false });
    expect(formatCardDisplay('Th')).toMatchObject({ label: 'T♥', isRed: true });
    expect(formatCardDisplay('7d')).toMatchObject({ label: '7♦', isRed: true });
    expect(formatCardDisplay('2c')).toMatchObject({ label: '2♣', isRed: false });
  });

  it('handles invalid card code safely', () => {
    expect(formatCardDisplay('')).toMatchObject({ label: '?', isRed: false });
  });
});
