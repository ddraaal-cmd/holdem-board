import { useId } from 'react';
import { getTierFromLp, type TierKey } from '../constants/badges';

interface TierEmblemProps {
  lp: number;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showTitle?: boolean;
  className?: string;
}

interface TierVisualTheme {
  bgStart: string;
  bgMid: string;
  bgEnd: string;
  border: string;
  innerBorder: string;
  text: string;
  accent: string;
  glow: string;
}

const TIER_THEMES: Record<TierKey, TierVisualTheme> = {
  ten: {
    bgStart: '#1e293b',
    bgMid: '#0f172a',
    bgEnd: '#090f1a',
    border: '#64748b',
    innerBorder: 'rgba(148, 163, 184, 0.28)',
    text: '#cbd5e1',
    accent: '#94a3b8',
    glow: 'none',
  },
  jack: {
    bgStart: '#5a341a',
    bgMid: '#361d0d',
    bgEnd: '#1f1007',
    border: '#d98c4a',
    innerBorder: 'rgba(245, 180, 120, 0.35)',
    text: '#fed7aa',
    accent: '#fb923c',
    glow: 'drop-shadow(0 0 4px rgba(217, 140, 74, 0.35))',
  },
  queen: {
    bgStart: '#475569',
    bgMid: '#1e293b',
    bgEnd: '#0f172a',
    border: '#e2e8f0',
    innerBorder: 'rgba(241, 245, 249, 0.45)',
    text: '#f8fafc',
    accent: '#cbd5e1',
    glow: 'drop-shadow(0 0 5px rgba(226, 232, 240, 0.45))',
  },
  king: {
    bgStart: '#78480a',
    bgMid: '#472804',
    bgEnd: '#261402',
    border: '#fcd34d',
    innerBorder: 'rgba(253, 224, 71, 0.45)',
    text: '#fef08a',
    accent: '#f59e0b',
    glow: 'drop-shadow(0 0 6px rgba(251, 191, 36, 0.5))',
  },
  ace: {
    bgStart: '#881337',
    bgMid: '#4c0519',
    bgEnd: '#24030c',
    border: '#fb7185',
    innerBorder: 'rgba(253, 164, 175, 0.45)',
    text: '#ffe4e6',
    accent: '#f43f5e',
    glow: 'drop-shadow(0 0 6px rgba(244, 63, 94, 0.55))',
  },
  royal: {
    bgStart: '#a21caf',
    bgMid: '#78350f',
    bgEnd: '#1e1b4b',
    border: '#fde047',
    innerBorder: 'rgba(254, 240, 138, 0.65)',
    text: '#fef9c3',
    accent: '#facc15',
    glow: 'drop-shadow(0 0 7px rgba(250, 204, 21, 0.65))',
  },
};

const SIZE_MAP = {
  xs: { w: 18, h: 24 },
  sm: { w: 24, h: 32 },
  md: { w: 32, h: 42 },
  lg: { w: 42, h: 56 },
} as const;

export function TierEmblem({
  lp,
  size = 'sm',
  showTitle = false,
  className = '',
}: TierEmblemProps) {
  const uid = useId().replace(/:/g, '');
  const tier = getTierFromLp(lp);
  const theme = TIER_THEMES[tier.key];
  const dims = SIZE_MAP[size];
  const gradId = `tier-bg-${tier.key}-${uid}`;
  const borderGradId = `tier-bd-${tier.key}-${uid}`;
  const isRoyal = tier.key === 'royal';

  return (
    <span
      className={`inline-flex items-center gap-1.5 shrink-0 ${className}`}
      title={`${tier.title} (${tier.subtitle})`}
    >
      <svg
        width={dims.w}
        height={dims.h}
        viewBox="0 0 36 48"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        style={{ filter: theme.glow }}
        aria-label={tier.title}
        className="shrink-0"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="36" y2="48" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={theme.bgStart} />
            <stop offset="52%" stopColor={theme.bgMid} />
            <stop offset="100%" stopColor={theme.bgEnd} />
          </linearGradient>
          <linearGradient
            id={borderGradId}
            x1="0"
            y1="0"
            x2="36"
            y2="48"
            gradientUnits="userSpaceOnUse"
          >
            {isRoyal ? (
              <>
                <stop offset="0%" stopColor="#fde047" />
                <stop offset="50%" stopColor="#f472b6" />
                <stop offset="100%" stopColor="#38bdf8" />
              </>
            ) : (
              <>
                <stop offset="0%" stopColor={theme.border} />
                <stop offset="100%" stopColor={theme.accent} />
              </>
            )}
          </linearGradient>
        </defs>

        {/* Outer Playing Card Shell */}
        <rect
          x="1.25"
          y="1.25"
          width="33.5"
          height="45.5"
          rx="6"
          fill={`url(#${gradId})`}
          stroke={`url(#${borderGradId})`}
          strokeWidth="2.2"
        />

        {/* Subtle Inner Frame */}
        <rect
          x="4.2"
          y="4.2"
          width="27.6"
          height="39.6"
          rx="3.6"
          stroke={theme.innerBorder}
          strokeWidth="0.9"
        />

        {/* Subtle Top-Left & Bottom-Right Spade Pips */}
        <path
          d="M8.5 8.5C8.5 8.5 6.4 10.6 6.4 11.7C6.4 12.4 6.9 12.8 7.5 12.8C7.9 12.8 8.2 12.6 8.4 12.3L8.1 13.7H8.9L8.6 12.3C8.8 12.6 9.1 12.8 9.5 12.8C10.1 12.8 10.6 12.4 10.6 11.7C10.6 10.6 8.5 8.5 8.5 8.5Z"
          fill={theme.accent}
          opacity="0.85"
        />
        <path
          d="M27.5 39.5C27.5 39.5 29.6 37.4 29.6 36.3C29.6 35.6 29.1 35.2 28.5 35.2C28.1 35.2 27.8 35.4 27.6 35.7L27.9 34.3H27.1L27.4 35.7C27.2 35.4 26.9 35.2 26.5 35.2C25.9 35.2 25.4 35.6 25.4 36.3C25.4 37.4 27.5 39.5 27.5 39.5Z"
          fill={theme.accent}
          opacity="0.85"
        />

        {/* Center Rank Symbol or Royal Crown */}
        {isRoyal ? (
          <g>
            <path
              d="M9.5 28.5L11.5 17.5L15.8 22L18 15.5L20.2 22L24.5 17.5L26.5 28.5H9.5Z"
              fill={theme.text}
              stroke={theme.accent}
              strokeWidth="1.1"
              strokeLinejoin="round"
            />
            <rect x="9.5" y="30" width="17" height="2.6" rx="1.2" fill={theme.accent} />
            <circle cx="18" cy="13.5" r="1.4" fill="#fef08a" />
            <circle cx="11.2" cy="15.7" r="1.1" fill="#f9a8d4" />
            <circle cx="24.8" cy="15.7" r="1.1" fill="#7dd3fc" />
          </g>
        ) : (
          <text
            x="18"
            y="29.5"
            textAnchor="middle"
            fill={theme.text}
            fontSize={tier.rankSymbol.length > 1 ? '15.5' : '19.5'}
            fontWeight="900"
            fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
            letterSpacing={tier.rankSymbol.length > 1 ? '-0.8' : '0'}
          >
            {tier.rankSymbol}
          </text>
        )}
      </svg>

      {showTitle && (
        <span className="text-xs font-extrabold text-slate-100 whitespace-nowrap">
          {tier.title}
        </span>
      )}
    </span>
  );
}
