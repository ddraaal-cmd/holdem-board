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
    box: 'w-[26px] h-[38px] rounded-md',
    rank: 'text-[9px] leading-none font-black',
    cornerSuit: 'text-[8px] leading-none',
    centerSuit: 'text-[13px] leading-none',
    cornerPad: 'top-0.5 left-0.5',
    backInner: 'inset-[2px] rounded-[4px]',
    backEmblem: 'text-[8px]',
  },
  sm: {
    box: 'w-8 h-[46px] [@media(max-height:700px)]:w-[28px] [@media(max-height:700px)]:h-[40px] rounded-lg',
    rank: 'text-[10px] leading-none font-black',
    cornerSuit: 'text-[8px] leading-none',
    centerSuit: 'text-[15px] leading-none',
    cornerPad: 'top-0.5 left-1',
    backInner: 'inset-[3px] rounded-[5px]',
    backEmblem: 'text-[10px]',
  },
  md: {
    // 5 cards fit cleanly in one row even on 360px/375x667 screens without wrapping
    box: 'w-[52px] h-[72px] [@media(max-height:700px)]:w-[48px] [@media(max-height:700px)]:h-[66px] sm:w-[58px] sm:h-[82px] rounded-xl',
    rank: 'text-[14px] [@media(max-height:700px)]:text-[13px] sm:text-base leading-none font-black',
    cornerSuit: 'text-[10px] sm:text-[11px] leading-none',
    centerSuit: 'text-[24px] [@media(max-height:700px)]:text-[22px] sm:text-[28px] leading-none',
    cornerPad: 'top-1 left-1.5',
    backInner: 'inset-[4px] rounded-[8px]',
    backEmblem: 'text-sm',
  },
  lg: {
    box: 'w-[58px] h-[80px] [@media(max-height:700px)]:w-[48px] [@media(max-height:700px)]:h-[66px] sm:w-[66px] sm:h-[92px] rounded-xl',
    rank: 'text-[15px] [@media(max-height:700px)]:text-[13px] sm:text-[18px] leading-none font-black',
    cornerSuit: 'text-[11px] [@media(max-height:700px)]:text-[10px] sm:text-xs leading-none',
    centerSuit: 'text-[28px] [@media(max-height:700px)]:text-[23px] sm:text-[34px] leading-none',
    cornerPad: 'top-1 left-1.5 sm:top-1.5 sm:left-2',
    backInner: 'inset-[4px] rounded-[8px]',
    backEmblem: 'text-sm sm:text-base',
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
      ? 'border-amber-300 ring-2 ring-amber-400 shadow-[0_0_20px_rgba(251,191,36,0.75)] -translate-y-1.5 z-10'
      : highlight === 'dimmed'
        ? 'opacity-40 saturate-75 brightness-90'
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
