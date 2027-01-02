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

/**
 * High-contrast v4 broadcast poker suit colors matching Phase 1 lobby cards:
 * ♠ #111827 (Charcoal), ♥ #DC2626 (Crimson), ♦ #2563EB (Cobalt Blue), ♣ #059669 (Emerald)
 */
function getSuitHexColor(suit: SuitKey, mode: DeckColorMode): string {
  if (mode === '4color') {
    if (suit === 'h') return '#DC2626';
    if (suit === 'd') return '#2563EB';
    if (suit === 'c') return '#059669';
    return '#111827';
  }
  return suit === 'h' || suit === 'd' ? '#DC2626' : '#111827';
}

function parseCardCode(code?: string): { displayRank: string; suit: SuitKey; symbol: string } | null {
  if (!code || code.length !== 2) return null;
  const rawRank = code[0].toUpperCase();
  const suit = code[1].toLowerCase() as SuitKey;
  if (!(suit in SUIT_SYMBOL)) return null;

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
    aceSvg: string;
    cornerPad: string;
    courtFrame: string;
    backInner: string;
    backEmblem: string;
  }
> = {
  xs: {
    box: 'w-[27px] h-[39px] rounded-[6px]',
    rank: 'text-[10px] leading-none font-black',
    cornerSuit: 'text-[8px] leading-none',
    centerSuit: 'text-[14px] leading-none',
    aceSvg: 'w-3.5 h-4',
    cornerPad: 'top-[2px] left-[3px]',
    courtFrame: 'inset-[1.5px] rounded-[4.5px]',
    backInner: 'inset-[2px] rounded-[4px]',
    backEmblem: 'text-[8px]',
  },
  sm: {
    box: 'w-[34px] h-[48px] [@media(max-height:700px)]:w-[30px] [@media(max-height:700px)]:h-[42px] rounded-[7px]',
    rank: 'text-[11px] leading-none font-black',
    cornerSuit: 'text-[8.5px] leading-none',
    centerSuit: 'text-[16px] leading-none',
    aceSvg: 'w-4 h-[18px]',
    cornerPad: 'top-[2.5px] left-[3.5px]',
    courtFrame: 'inset-[2px] rounded-[5px]',
    backInner: 'inset-[3px] rounded-[5px]',
    backEmblem: 'text-[10px]',
  },
  md: {
    // 5 community cards fit cleanly in one row on 375px width with oversized legible rank & suit
    box: 'w-[55px] h-[76px] [@media(max-height:700px)]:w-[50px] [@media(max-height:700px)]:h-[69px] sm:w-[60px] sm:h-[84px] rounded-[10px]',
    rank: 'text-[16px] [@media(max-height:700px)]:text-[14.5px] sm:text-[17px] leading-none font-black',
    cornerSuit: 'text-[11px] [@media(max-height:700px)]:text-[10px] sm:text-[12px] leading-none',
    centerSuit: 'text-[27px] [@media(max-height:700px)]:text-[24px] sm:text-[30px] leading-none',
    aceSvg: 'w-[26px] h-[30px] [@media(max-height:700px)]:w-[23px] [@media(max-height:700px)]:h-[27px] sm:w-[29px] sm:h-[34px]',
    cornerPad: 'top-[4.5px] left-[5.5px]',
    courtFrame: 'inset-[3px] rounded-[7px]',
    backInner: 'inset-[3.5px] rounded-[7px]',
    backEmblem: 'text-sm',
  },
  lg: {
    // Hero hole cards: maximized legibility on 375px mobile without cramping the Hero Dock
    box: 'w-[60px] h-[84px] [@media(max-height:700px)]:w-[52px] [@media(max-height:700px)]:h-[72px] sm:w-[68px] sm:h-[94px] rounded-[11px]',
    rank: 'text-[17.5px] [@media(max-height:700px)]:text-[15.5px] sm:text-[19px] leading-none font-black',
    cornerSuit: 'text-[12px] [@media(max-height:700px)]:text-[11px] sm:text-[13px] leading-none',
    centerSuit: 'text-[31px] [@media(max-height:700px)]:text-[26px] sm:text-[36px] leading-none',
    aceSvg: 'w-[30px] h-[34px] [@media(max-height:700px)]:w-[25px] [@media(max-height:700px)]:h-[29px] sm:w-[34px] sm:h-[39px]',
    cornerPad: 'top-[5px] left-[6px] sm:top-[6px] sm:left-[7px]',
    courtFrame: 'inset-[3.5px] rounded-[8px]',
    backInner: 'inset-[4px] rounded-[7.5px]',
    backEmblem: 'text-sm sm:text-base',
  },
};

export function PlayingCard({
  code,
  variant,
  size = 'md',
  deckColorMode = '4color',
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

  // Winning Best-Five highlight: clean Emerald + Champagne Gold ring (zero garish neon)
  const highlightClass =
    highlight === 'winner'
      ? 'border-[#D4B982] ring-2 ring-emerald-400/90 shadow-[0_0_18px_rgba(16,185,129,0.52),0_0_8px_rgba(212,185,130,0.45)] -translate-y-1.5 z-10'
      : highlight === 'dimmed'
        ? 'opacity-40 saturate-75 brightness-90'
        : '';

  const animStyle = animationDelayMs > 0 ? { animationDelay: `${animationDelayMs}ms` } : undefined;

  if (resolvedVariant === 'empty') {
    return (
      <div
        aria-hidden="true"
        className={`relative shrink-0 select-none ${styles.box} bg-[#051418]/55 border border-dashed border-emerald-400/20 shadow-inner flex items-center justify-center ${className}`}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400/20" />
      </div>
    );
  }

  if (resolvedVariant === 'hidden') {
    return (
      <div
        aria-label="뒷면 카드"
        style={animStyle}
        className={`relative shrink-0 select-none ${styles.box} card-back-pattern border border-[#D4B982]/45 shadow-[0_6px_14px_rgba(0,0,0,0.52)] transition-all duration-300 ease-out ${animClass} ${highlightClass} ${className}`}
      >
        <div
          className={`absolute ${styles.backInner} border border-[#D4B982]/38 flex items-center justify-center`}
        >
          <span className={`${styles.backEmblem} text-[#D4B982]/70 font-serif leading-none`}>♠</span>
        </div>
      </div>
    );
  }

  const parsed = parseCardCode(code);
  if (!parsed) {
    return (
      <div
        className={`relative shrink-0 select-none ${styles.box} bg-[#F8FAFC] border border-slate-300 text-slate-700 flex items-center justify-center font-bold ${className}`}
      >
        ?
      </div>
    );
  }

  const suitHex = getSuitHexColor(parsed.suit, deckColorMode);
  const isTen = parsed.displayRank === '10';
  const isCourt =
    parsed.displayRank === 'J' || parsed.displayRank === 'Q' || parsed.displayRank === 'K';
  const isAceSpade = parsed.displayRank === 'A' && parsed.suit === 's';

  return (
    <div
      aria-label={`${parsed.displayRank}${parsed.symbol}`}
      style={{ ...animStyle, color: suitHex }}
      className={`relative shrink-0 select-none ${styles.box} bg-[#F8FAFC] border border-slate-300/90 shadow-[0_6px_14px_rgba(0,0,0,0.45)] transition-all duration-300 ease-out ${animClass} ${highlightClass} ${className}`}
    >
      {/* Court Cards (J / Q / K): Ultra-thin Champagne Gold inner hairline frame */}
      {isCourt && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute ${styles.courtFrame} border border-[#D4B982]/65`}
        />
      )}

      {/* Top-Left High-Legibility Rank + Suit Index */}
      <div className={`absolute z-10 ${styles.cornerPad} flex flex-col items-center`}>
        <span className={`${styles.rank} ${isTen ? 'tracking-[-0.1em]' : 'tracking-[-0.03em]'}`}>
          {parsed.displayRank}
        </span>
        <span className={`${styles.cornerSuit} mt-[1px]`}>{parsed.symbol}</span>
      </div>

      {/* Single Clean Center Suit (Standalone heavyweight Ace of Spades with NO circular ring) */}
      <div className="absolute inset-0 flex items-center justify-center pt-3 pl-1.5">
        {isAceSpade ? (
          <svg
            viewBox="0 0 64 72"
            className={styles.aceSvg}
            aria-hidden="true"
          >
            <path
              d="M32 6C32 6 10 25.8 10 39.2C10 47.4 16.2 53 23.4 53C27.1 53 30.1 51.4 32 48.8C33.9 51.4 36.9 53 40.6 53C47.8 53 54 47.4 54 39.2C54 25.8 32 6 32 6Z"
              fill={suitHex}
            />
            <path d="M32 46.5L23.5 65H40.5L32 46.5Z" fill={suitHex} />
          </svg>
        ) : (
          <span className={styles.centerSuit}>{parsed.symbol}</span>
        )}
      </div>
    </div>
  );
}
