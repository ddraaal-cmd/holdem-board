import { getTierFromLp, type TierKey } from '../constants/badges';

interface TierEmblemProps {
  lp: number;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showTitle?: boolean;
  /** Adds a subtle emerald floating ring accent (used on the player's own HUD mini card) */
  highlightRing?: boolean;
  className?: string;
}

type MiniSuit = '♠' | '♥' | '♦' | '♣';

interface TierMiniCardSpec {
  rank: string;
  suit: MiniSuit;
  suitColor: string;
  isCourt: boolean;
  isRoyal: boolean;
}

/**
 * Unified v4 broadcast poker mini-card palette matching TierCarousel3D & PlayingCard:
 * ♠ #111827 (Charcoal), ♥ #DC2626 (Crimson), ♦ #2563EB (Cobalt), ♣ #059669 (Emerald)
 */
const TIER_MINI_SPECS: Record<TierKey, TierMiniCardSpec> = {
  ten: {
    rank: '10',
    suit: '♣',
    suitColor: '#059669',
    isCourt: false,
    isRoyal: false,
  },
  jack: {
    rank: 'J',
    suit: '♦',
    suitColor: '#2563EB',
    isCourt: true,
    isRoyal: false,
  },
  queen: {
    rank: 'Q',
    suit: '♥',
    suitColor: '#DC2626',
    isCourt: true,
    isRoyal: false,
  },
  king: {
    rank: 'K',
    suit: '♠',
    suitColor: '#111827',
    isCourt: true,
    isRoyal: false,
  },
  ace: {
    rank: 'A',
    suit: '♠',
    suitColor: '#111827',
    isCourt: false,
    isRoyal: false,
  },
  royal: {
    rank: '♛',
    suit: '♠',
    suitColor: '#111827',
    isCourt: true,
    isRoyal: true,
  },
};

const SIZE_STYLES = {
  xs: {
    card: 'w-[18px] h-[25px] rounded-[4px]',
    goldFrame: 'inset-[1.5px] rounded-[2.5px]',
    rankPos: 'top-[1.5px] left-[2px]',
    rankText: 'text-[8.5px]',
    rankTextTen: 'text-[7.5px] tracking-[-0.07em]',
    crownSvg: 'w-[9px] h-[7px]',
    suitPos: 'bottom-[1.5px] right-[2px]',
    suitSvg: 'w-[8.5px] h-[9px]',
    cornerSuit: null,
  },
  sm: {
    card: 'w-6 h-[34px] rounded-[5px]',
    goldFrame: 'inset-[2px] rounded-[3px]',
    rankPos: 'top-[2.5px] left-[3px]',
    rankText: 'text-[10.5px]',
    rankTextTen: 'text-[9px] tracking-[-0.07em]',
    crownSvg: 'w-[11px] h-[8.5px]',
    suitPos: 'bottom-[2.5px] right-[3px]',
    suitSvg: 'w-[11.5px] h-[12px]',
    cornerSuit: null,
  },
  md: {
    card: 'w-8 h-[45px] rounded-[6px]',
    goldFrame: 'inset-[2.5px] rounded-[3.5px]',
    rankPos: 'top-[3px] left-[4px]',
    rankText: 'text-[12px]',
    rankTextTen: 'text-[10.5px] tracking-[-0.06em]',
    crownSvg: 'w-[13px] h-[10px]',
    suitPos: 'bottom-[4px] right-[4px]',
    suitSvg: 'w-[15px] h-[16px]',
    cornerSuit: 'text-[7.5px]',
  },
  lg: {
    card: 'w-11 h-[62px] rounded-[8px]',
    goldFrame: 'inset-[3px] rounded-[5px]',
    rankPos: 'top-[4px] left-[5px]',
    rankText: 'text-[15px]',
    rankTextTen: 'text-[13px] tracking-[-0.06em]',
    crownSvg: 'w-[16px] h-[12px]',
    suitPos: 'bottom-[5.5px] right-[5.5px]',
    suitSvg: 'w-[21px] h-[22px]',
    cornerSuit: 'text-[9.5px]',
  },
} as const;

/** Crisp broadcast vector suit icons (standalone clean silhouettes, zero circle border on A♠) */
function MiniSuitIcon({
  suit,
  color,
  className,
}: {
  suit: MiniSuit;
  color: string;
  className: string;
}) {
  if (suit === '♠') {
    return (
      <svg viewBox="0 0 24 26" fill="none" className={className} aria-hidden="true">
        <path
          d="M12 2C12 2 3.2 10.6 3.2 15.8C3.2 18.8 5.4 20.8 8 20.8C9.7 20.8 11 19.9 11.7 18.6L10.3 24H13.7L12.3 18.6C13 19.9 14.3 20.8 16 20.8C18.6 20.8 20.8 18.8 20.8 15.8C20.8 10.6 12 2 12 2Z"
          fill={color}
        />
      </svg>
    );
  }
  if (suit === '♥') {
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
        <path
          d="M12 21.5C12 21.5 2.5 14.8 2.5 8.6C2.5 5.3 5 3 8 3C10 3 11.4 4.1 12 5.6C12.6 4.1 14 3 16 3C19 3 21.5 5.3 21.5 8.6C21.5 14.8 12 21.5 12 21.5Z"
          fill={color}
        />
      </svg>
    );
  }
  if (suit === '♦') {
    return (
      <svg viewBox="0 0 24 26" fill="none" className={className} aria-hidden="true">
        <path d="M12 1.8L21.2 13L12 24.2L2.8 13L12 1.8Z" fill={color} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 26" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="8.2" r="4.3" fill={color} />
      <circle cx="7.4" cy="14.2" r="4.3" fill={color} />
      <circle cx="16.6" cy="14.2" r="4.3" fill={color} />
      <path d="M12 13.8L9.2 23.2H14.8L12 13.8Z" fill={color} />
    </svg>
  );
}

function MiniRoyalCrownIcon({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 24 18" fill="none" className={className} aria-hidden="true">
      <path
        d="M2.5 14.5L4.5 5.5L9 10L12 3.5L15 10L19.5 5.5L21.5 14.5H2.5Z"
        fill="#D4B982"
        stroke="#9E7F40"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <rect x="2.5" y="15.5" width="19" height="1.8" rx="0.9" fill="#9E7F40" />
    </svg>
  );
}

export function TierEmblem({
  lp,
  size = 'sm',
  showTitle = false,
  highlightRing = false,
  className = '',
}: TierEmblemProps) {
  const tier = getTierFromLp(lp);
  const spec = TIER_MINI_SPECS[tier.key];
  const st = SIZE_STYLES[size];
  const isTen = spec.rank.length > 1;

  const outerSurfaceClasses = highlightRing
    ? spec.isCourt
      ? 'border-[#D4B982] ring-1 ring-emerald-400/60 shadow-[0_0_10px_rgba(16,185,129,0.28),0_2px_6px_rgba(0,0,0,0.48)]'
      : 'border-slate-300/95 ring-1 ring-emerald-400/65 shadow-[0_0_10px_rgba(16,185,129,0.3),0_2px_6px_rgba(0,0,0,0.48)]'
    : spec.isCourt
      ? 'border-[#D4B982]/90 shadow-[0_2px_6px_rgba(0,0,0,0.45)]'
      : 'border-slate-300/90 shadow-[0_2px_6px_rgba(0,0,0,0.45)]';

  return (
    <span
      className={`inline-flex items-center gap-1.5 shrink-0 ${className}`}
      title={`${tier.title} (${tier.subtitle})`}
    >
      <span
        role="img"
        aria-label={tier.title}
        className={`relative aspect-[5/7] inline-block shrink-0 bg-[#F8FAFC] border overflow-hidden select-none ${st.card} ${outerSurfaceClasses}`}
      >
        {/* Subtle Champagne Gold Inner Hairline Accent for J / Q / K / Royal */}
        {spec.isCourt && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute border ${
              spec.isRoyal ? 'border-[#D4B982]/90' : 'border-[#D4B982]/70'
            } ${st.goldFrame}`}
          />
        )}

        {/* Top-Left Rank (or Gold Crown for Royal) */}
        <span
          className={`absolute flex flex-col items-center leading-none font-black ${st.rankPos}`}
          style={{ color: spec.isRoyal ? '#9E7F40' : spec.suitColor }}
        >
          {spec.isRoyal ? (
            <MiniRoyalCrownIcon className={st.crownSvg} />
          ) : (
            <span className={isTen ? st.rankTextTen : st.rankText}>{spec.rank}</span>
          )}
          {st.cornerSuit && (
            <span
              className={`${st.cornerSuit} leading-none mt-[1px] font-bold`}
              style={{ color: spec.suitColor }}
            >
              {spec.suit}
            </span>
          )}
        </span>

        {/* Bottom-Right Balanced High-Contrast Broadcast Suit Silhouette */}
        <span className={`absolute flex items-center justify-center ${st.suitPos}`}>
          <MiniSuitIcon suit={spec.suit} color={spec.suitColor} className={st.suitSvg} />
        </span>
      </span>

      {showTitle && (
        <span className="text-xs font-extrabold text-slate-100 whitespace-nowrap">
          {tier.title}
        </span>
      )}
    </span>
  );
}
