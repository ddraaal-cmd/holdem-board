export type CardRank = '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'T' | 'J' | 'Q' | 'K' | 'A';
export type CardSuit = 's' | 'h' | 'd' | 'c';

export interface FormattedCard {
  code: string;
  rank: string;
  suitSymbol: string;
  isRed: boolean;
  label: string;
}

const SUIT_SYMBOLS: Record<CardSuit, string> = {
  s: '♠',
  h: '♥',
  d: '♦',
  c: '♣',
};

export function formatCardDisplay(code: string): FormattedCard {
  if (typeof code !== 'string' || code.length !== 2) {
    return {
      code,
      rank: '?',
      suitSymbol: '',
      isRed: false,
      label: '?',
    };
  }

  const rank = code[0].toUpperCase();
  const suit = code[1].toLowerCase() as CardSuit;
  const suitSymbol = SUIT_SYMBOLS[suit] ?? '?';
  const isRed = suit === 'h' || suit === 'd';

  return {
    code,
    rank,
    suitSymbol,
    isRed,
    label: `${rank}${suitSymbol}`,
  };
}
