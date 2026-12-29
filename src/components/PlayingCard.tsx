import type { DeckColorMode } from '../lib/uiPrefs';

export type PlayingCardSize = 'xs' | 'sm' | 'md' | 'lg';
export type PlayingCardVariant = 'face' | 'hidden' | 'empty';
export type PlayingCardHighlight = 'none' | 'winner' | 'dimmed';
export type PlayingCardAnimation = 'none' | 'deal' | 'flip';

interface PlayingCardProps {
  /** Standard 2-char card code (e.g. "As", "Th", "7d", "2c"). Internal "T" renders as "10". */
  code?: string;
  variant?: PlayingCardVariant;
  size?: PlayingCardSize;
  deckColorMode?: DeckColorMode;
  highlight?: PlayingCardHighlight;
  animate?: PlayingCardAnimation;
  animationDelayMs?: number;
  className?: string;
}

type SuitKey = 's' | 'h' | 'd' | 'c';

const SUIT_SYMBOL: Record<SuitKey, string> = {
  s: '♠',
  h: '♥',
  d: '♦',
  c: '♣',
};

function getSuitColorClass(suit: SuitKey, mode: DeckColorMode): string {
  if (mode === '4color') {
    if (suit === 'h') return 'text-red-600';
    if (suit === 'd') return 'text-blue-600';
    if (suit === 'c') return 'text-emerald-700';
    return 'text-slate-900';
  }
  // Standard 2-color deck
  return suit === 'h' || suit === 'd' ? 'text-red-600' : 'text-slate-900';
}

function parseCardCode(code?: string): { displayRank: string; suit: SuitKey; symbol: string } | null {
  if (!code || code.length !== 2) return null;
  const rawRank = code[0].toUpperCase();
  const suit = code[1].toLowerCase() as SuitKey;
  if (!(suit in SUIT_SYMBOL)) return null;

  // Always render internal "T" as "10" for natural playing card readability
  const displayRank = rawRank === 'T' ? '10' : rawRank;
  return {
    displayRank,
    suit,
    symbol: SUIT_SYMBOL[suit],
  };
}

const SIZE_CLASSES: Record<
  PlayingCardSize,
  {
    box: string;
    rank: string;
    cornerSuit: string;
    centerSuit: string;
    cornerPad: string;
    backInner: string;
    backEmblem: string;
  }
> = {
  xs: {
    box: 'w-7 h-10 rounded-md',
    rank: 'text-[10px] leading-none font-black',
    cornerSuit: 'text-[8px] leading-none',
    centerSuit: 'text-sm leading-none',
    cornerPad: 'top-0.5 left-1',
    backInner: 'inset-[2px] rounded-[4px]',
    backEmblem: 'text-[9px]',
  },
  sm: {
    box: 'w-9 h-[52px] rounded-lg',
    rank: 'text-[11px] leading-none font-black',
    cornerSuit: 'text-[9px] leading-none',
    centerSuit: 'text-base leading-none',
    cornerPad: 'top-1 left-1',
    backInner: 'inset-[3px] rounded-[5px]',
    backEmblem: 'text-[11px]',
  },
  md: {
    // 5 cards fit cleanly in one row even on 360px mobile screens (54*5 + 6*4 = 294px)
    box: 'w-[54px] h-[76px] sm:w-[58px] sm:h-[82px] rounded-xl',
    rank: 'text-[15px] sm:text-base leading-none font-black',
    cornerSuit: 'text-[11px] leading-none',
    centerSuit: 'text-[26px] sm:text-[28px] leading-none',
    cornerPad: 'top-1.5 left-1.5',
    backInner: 'inset-[4px] rounded-[8px]',
    backEmblem: 'text-sm',
  },
  lg: {
    box: 'w-[66px] h-[94px] rounded-xl',
    rank: 'text-[18px] leading-none font-black',
    cornerSuit: 'text-xs leading-none',
    centerSuit: 'text-[34px] leading-none',
    cornerPad: 'top-1.5 left-2',
    backInner: 'inset-[5px] rounded-[8px]',
    backEmblem: 'text-base',
  },
};

export function PlayingCard({
  code,
  variant,
  size = 'md',
  deckColorMode = '2color',
  highlight = 'none',
  animate = 'none',
  animationDelayMs = 0,
  className = '',
}: PlayingCardProps) {
  const styles = SIZE_CLASSES[size];
  const resolvedVariant: PlayingCardVariant = variant ?? (code ? 'face' : 'empty');

  const animClass =
    animate === 'flip'
      ? 'animate-card-flip'
      : animate === 'deal'
        ? 'animate-card-deal'
        : '';

  const highlightClass =
    highlight === 'winner'
      ? 'ring-2 ring-amber-400 shadow-[0_0_18px_rgba(251,191,36,0.65)] -translate-y-1.5 z-10'
      : highlight === 'dimmed'
        ? 'opacity-45 saturate-75 brightness-90'
        : '';

  const animStyle = animationDelayMs > 0 ? { animationDelay: `${animationDelayMs}ms` } : undefined;

  if (resolvedVariant === 'empty') {
    return (
      <div
        aria-hidden="true"
        className={`relative shrink-0 select-none ${styles.box} bg-emerald-950/35 border border-dashed border-emerald-400/25 shadow-inner flex items-center justify-center ${className}`}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500/20" />
      </div>
    );
  }

  if (resolvedVariant === 'hidden') {
    return (
      <div
        aria-label="뒷면 카드"
        style={animStyle}
        className={`relative shrink-0 select-none ${styles.box} card-back-pattern border border-slate-500/70 shadow-md shadow-black/50 transition-all duration-300 ease-out ${animClass} ${highlightClass} ${className}`}
      >
        <div
          className={`absolute ${styles.backInner} border border-amber-300/35 flex items-center justify-center`}
        >
          <span className={`${styles.backEmblem} text-amber-300/45 font-serif`}>♠</span>
        </div>
      </div>
    );
  }

  const parsed = parseCardCode(code);
  if (!parsed) {
    return (
      <div
        className={`relative shrink-0 select-none ${styles.box} bg-slate-200 border border-slate-400 text-slate-700 flex items-center justify-center font-bold ${className}`}
      >
        ?
      </div>
    );
  }

  const colorClass = getSuitColorClass(parsed.suit, deckColorMode);
  const isTen = parsed.displayRank === '10';

  return (
    <div
      aria-label={`${parsed.displayRank}${parsed.symbol}`}
      style={animStyle}
      className={`relative shrink-0 select-none ${styles.box} bg-gradient-to-b from-white via-[#fcfbf7] to-[#f1efe7] border border-slate-300/95 shadow-md shadow-black/45 transition-all duration-300 ease-out ${colorClass} ${animClass} ${highlightClass} ${className}`}
    >
      {/* Top-Left Rank + Small Suit */}
      <div className={`absolute ${styles.cornerPad} flex flex-col items-center`}>
        <span className={`${styles.rank} ${isTen ? 'tracking-[-0.09em]' : ''}`}>
          {parsed.displayRank}
        </span>
        <span className={`${styles.cornerSuit} mt-0.5`}>{parsed.symbol}</span>
      </div>

      {/* Large Center/Lower Suit Icon for Mobile Readability */}
      <div className="absolute inset-0 flex items-center justify-center pt-2.5 pl-1">
        <span className={styles.centerSuit}>{parsed.symbol}</span>
      </div>
    </div>
  );
}
