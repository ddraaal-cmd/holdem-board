import { useId } from 'react';
import { BADGE_BY_ID, type BadgeId } from '../constants/badges';

export type BadgeIconSize = 'xs' | 'sm' | 'md' | 'lg';

interface BadgeIconProps {
  badgeId: BadgeId | string;
  size?: BadgeIconSize;
  /** Monochrome dark silhouette preserving the unique SVG outline for unobtained badges */
  locked?: boolean;
  className?: string;
}

const SIZE_PX: Record<BadgeIconSize, number> = {
  xs: 16,
  sm: 24,
  md: 44,
  lg: 56,
};

/**
 * Hand-crafted custom inline SVG emblems (viewBox 0 0 48 48) for all 18 official Pocket Arena badges.
 * Bold outer silhouettes ensure crisp legibility even at 16px (`xs`) while rich dual-tone gradients shine at `lg`.
 */
export function BadgeIcon({
  badgeId,
  size = 'sm',
  locked = false,
  className = '',
}: BadgeIconProps) {
  const uid = useId().replace(/:/g, '');
  const px = SIZE_PX[size];
  const def = BADGE_BY_ID[badgeId];
  const glow = !locked && def && (size === 'md' || size === 'lg')
    ? `drop-shadow(0 0 6px ${def.theme.glowColor})`
    : undefined;

  const filterStyle = locked
    ? 'grayscale(100%) brightness(0.62) contrast(0.95)'
    : glow;

  const renderArtwork = () => {
    switch (badgeId) {
      // ======================================================================
      // 1. 블러핑 장인 (bluff_master) ★ — Tilted quirky jester hat + winking trickster grin
      //    Colors: Neon Purple (#A855F7) + Acid Lime (#BEF264) + Hot Magenta (#EC4899)
      // ======================================================================
      case 'bluff_master':
        return (
          <>
            <defs>
              <linearGradient id={`bm-hat-${uid}`} x1="6" y1="4" x2="42" y2="26" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#A855F7" />
                <stop offset="55%" stopColor="#9333EA" />
                <stop offset="100%" stopColor="#EC4899" />
              </linearGradient>
              <linearGradient id={`bm-face-${uid}`} x1="12" y1="22" x2="36" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#2E1065" />
                <stop offset="100%" stopColor="#0F172A" />
              </linearGradient>
            </defs>
            {/* Tilted Quirky 3-Prong Jester Hat */}
            <path
              d="M11 23C6 16 4 10 9 7C13 5 17 11 19 16L22 7C25 5 29 10 28 17C33 11 39 9 42 13C44 16 40 21 35 24Z"
              fill={`url(#bm-hat-${uid})`}
              stroke="#E9D5FF"
              strokeWidth="2"
              strokeLinejoin="round"
            />
            {/* Hot Magenta Asymmetric Stripe */}
            <path
              d="M19 16L22 7C24 6 27 9 27.5 16.5L19 20Z"
              fill="#EC4899"
              opacity="0.9"
            />
            {/* 3 Acid-Lime Jester Bells */}
            <circle cx="8" cy="8.5" r="3" fill="#BEF264" stroke="#365314" strokeWidth="1.4" />
            <circle cx="23.5" cy="5.5" r="2.8" fill="#BEF264" stroke="#365314" strokeWidth="1.4" />
            <circle cx="41.5" cy="13.5" r="3" fill="#BEF264" stroke="#365314" strokeWidth="1.4" />
            {/* Trickster Mask / Face Silhouette */}
            <path
              d="M11 23C15 19.5 31 19 36 23.5C38 30 35 41 24 43.5C13 41.5 9.5 31 11 23Z"
              fill={`url(#bm-face-${uid})`}
              stroke="#A855F7"
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            {/* Hat Brim Zigzag */}
            <path
              d="M11.5 23.5L16 20.5L21 23.5L26.5 20.5L31.5 23.5L36 22"
              stroke="#BEF264"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {/* Left Eye: Cheeky Wink (`>`) */}
            <path
              d="M15.5 27.5L20 29.8L15.5 32"
              stroke="#BEF264"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {/* Right Eye: Gleaming Sharp Trickster Diamond Eye */}
            <path
              d="M25.5 29.5L29.5 26.8L33.2 29.5L29.5 32.2Z"
              fill="#BEF264"
            />
            <circle cx="29.5" cy="29.5" r="1.3" fill="#1E1B4B" />
            {/* Asymmetric Mischievous Smirk */}
            <path
              d="M16.5 35.5C20 39 28.5 39.2 33 34"
              stroke="#EC4899"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
            <path
              d="M17.5 35.5C21 38.2 28 38.4 32.2 34.4"
              stroke="#BEF264"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </>
        );

      // ======================================================================
      // 2. 7-2의 저주 (seven_two_curse) — Devil horns & tail cursed card + "7·2"
      //    Colors: Toxic Emerald (#10B981) + Dark Violet (#6D28D9)
      // ======================================================================
      case 'seven_two_curse':
        return (
          <>
            <defs>
              <linearGradient id={`st-bg-${uid}`} x1="10" y1="8" x2="38" y2="42" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#6D28D9" />
                <stop offset="100%" stopColor="#1E1B4B" />
              </linearGradient>
            </defs>
            {/* Pointed Devil Tail Curving Bottom-Right */}
            <path
              d="M34 36C41 37 43 32 41 28L44 26L40 24.5L39 28.5"
              stroke="#10B981"
              strokeWidth="2.3"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="#10B981"
            />
            {/* Twin Mischievous Devil Horns */}
            <path d="M14 14C10 10 9 5.5 12.5 4.5C15 7.5 16.5 10.5 18.5 12.5Z" fill="#10B981" stroke="#064E3B" strokeWidth="1.4" strokeLinejoin="round" />
            <path d="M34 14C38 10 39 5.5 35.5 4.5C33 7.5 31.5 10.5 29.5 12.5Z" fill="#10B981" stroke="#064E3B" strokeWidth="1.4" strokeLinejoin="round" />
            {/* Cursed Playing Card */}
            <rect
              x="11"
              y="11"
              width="25"
              height="32"
              rx="4.5"
              transform="rotate(-5 23.5 27)"
              fill={`url(#st-bg-${uid})`}
              stroke="#10B981"
              strokeWidth="2.3"
            />
            {/* Bold 7·2 Stamped Symbol */}
            <text
              x="23.5"
              y="32"
              textAnchor="middle"
              fill="#A7F3D0"
              fontSize="14.5"
              fontWeight="900"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
              letterSpacing="-1"
            >
              7·2
            </text>
            {/* Toxic Accent Corner Pips */}
            <circle cx="15.5" cy="16.5" r="1.5" fill="#10B981" />
            <circle cx="31.5" cy="37.5" r="1.5" fill="#10B981" />
          </>
        );

      // ======================================================================
      // 3. 공식 억까 (official_badbeat) — Lightning splitting an Ace card diagonally
      //    Colors: Electric Yellow (#FACC15) + Storm Steel Blue (#64748B)
      // ======================================================================
      case 'official_badbeat':
        return (
          <>
            <defs>
              <linearGradient id={`ob-card-${uid}`} x1="8" y1="8" x2="40" y2="42" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#94A3B8" />
                <stop offset="100%" stopColor="#334155" />
              </linearGradient>
            </defs>
            {/* Left Split Half of Ace Card */}
            <path
              d="M11 11C11 8.8 12.8 7 15 7H27L19 25L24 27L17 41H15C12.8 41 11 39.2 11 37V11Z"
              fill={`url(#ob-card-${uid})`}
              stroke="#CBD5E1"
              strokeWidth="1.9"
              strokeLinejoin="round"
            />
            {/* Right Split Half (Offset Down-Right) */}
            <path
              d="M32 9H34C36.2 9 38 10.8 38 13V39C38 41.2 36.2 43 34 43H22L29 27L24 25L32 9Z"
              fill="#475569"
              stroke="#94A3B8"
              strokeWidth="1.9"
              strokeLinejoin="round"
            />
            {/* Bold "A" Mark on Left Half */}
            <text
              x="16.2"
              y="19"
              textAnchor="middle"
              fill="#F8FAFC"
              fontSize="10"
              fontWeight="900"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
            >
              A
            </text>
            {/* Blazing Diagonal Lightning Bolt */}
            <path
              d="M31.5 3.5L17.5 23.5H24.5L16.5 44.5L32.5 22.5H25.5L31.5 3.5Z"
              fill="#FACC15"
              stroke="#713F12"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            {/* Electric Sparks */}
            <circle cx="9" cy="25" r="1.6" fill="#FACC15" />
            <circle cx="40.5" cy="18" r="1.7" fill="#FEF08A" />
          </>
        );

      // ======================================================================
      // 4. 리버의 축복 (river_miracle) — Radiant final card rising from cyan waves
      //    Colors: Aqua Cyan (#22D3EE) + Champagne Gold (#FDE68A)
      // ======================================================================
      case 'river_miracle':
        return (
          <>
            <defs>
              <linearGradient id={`rm-card-${uid}`} x1="16" y1="8" x2="32" y2="33" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FEF9C3" />
                <stop offset="100%" stopColor="#F59E0B" />
              </linearGradient>
              <linearGradient id={`rm-wave-${uid}`} x1="4" y1="30" x2="44" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#22D3EE" />
                <stop offset="100%" stopColor="#0284C7" />
              </linearGradient>
            </defs>
            {/* Champagne Gold Halo Rays */}
            <path
              d="M24 3V8M10 9L13.5 12.5M38 9L34.5 12.5M6 19H10.5M37.5 19H42"
              stroke="#FDE68A"
              strokeWidth="2.3"
              strokeLinecap="round"
            />
            {/* Dramatic Rising River Card */}
            <rect
              x="15.5"
              y="10"
              width="17"
              height="23"
              rx="3.2"
              fill={`url(#rm-card-${uid})`}
              stroke="#FEF08A"
              strokeWidth="1.8"
            />
            {/* Star Sparkle on Card Face */}
            <path
              d="M24 15.5L25.7 19.6L29.8 21.3L25.7 23L24 27.1L22.3 23L18.2 21.3L22.3 19.6Z"
              fill="#0E7490"
            />
            {/* Rolling River Waves */}
            <path
              d="M5 33C9 29 14 29 18 33C22 37 26 37 30 33C34 29 39 29 43 33V40C43 42 41 43.5 39 43.5H9C7 43.5 5 42 5 40V33Z"
              fill={`url(#rm-wave-${uid})`}
              stroke="#67E8F9"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            <path
              d="M9 38C13 35.5 17 35.5 21 38C25 40.5 29 40.5 33 38C36 36.2 38.5 36.2 40 37.5"
              stroke="#CFFAFE"
              strokeWidth="1.6"
              strokeLinecap="round"
              fill="none"
            />
          </>
        );

      // ======================================================================
      // 5. 히어로 콜 (hero_call) — Piercing hawk eye + sniper crosshair ring
      //    Colors: Cobalt Blue (#3B82F6) + Ice White (#E0F2FE)
      // ======================================================================
      case 'hero_call':
        return (
          <>
            <defs>
              <radialGradient id={`hc-iris-${uid}`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#E0F2FE" />
                <stop offset="55%" stopColor="#3B82F6" />
                <stop offset="100%" stopColor="#1D4ED8" />
              </radialGradient>
            </defs>
            {/* Outer Precision Crosshair Ring */}
            <circle
              cx="24"
              cy="24"
              r="18"
              stroke="#3B82F6"
              strokeWidth="2.2"
              strokeDasharray="16 5"
              fill="rgba(15, 23, 42, 0.72)"
            />
            {/* Crosshair Cardinal Ticks */}
            <path
              d="M24 3V10M24 38V45M3 24H10M38 24H45"
              stroke="#E0F2FE"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
            {/* Sharp Hawk Eye Almond */}
            <path
              d="M8.5 24C12.8 16.5 18.5 14.2 24 14.2C29.5 14.2 35.2 16.5 39.5 24C35.2 31.5 29.5 33.8 24 33.8C18.5 33.8 12.8 31.5 8.5 24Z"
              fill="#0F172A"
              stroke="#E0F2FE"
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            {/* Piercing Cobalt Iris & Sharp Pupil */}
            <circle cx="24" cy="24" r="7" fill={`url(#hc-iris-${uid})`} stroke="#93C5FD" strokeWidth="1.4" />
            <circle cx="24" cy="24" r="3" fill="#0F172A" />
            <circle cx="26.2" cy="21.6" r="1.6" fill="#FFFFFF" />
          </>
        );

      // ======================================================================
      // 6. 히어로 폴드 (hero_fold) — Angular steel shield + disciplined folding card
      //    Colors: Titanium Silver (#CBD5E1) + Deep Mint Shield (#2DD4BF)
      // ======================================================================
      case 'hero_fold':
        return (
          <>
            <defs>
              <linearGradient id={`hf-sh-${uid}`} x1="8" y1="6" x2="40" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#134E4A" />
                <stop offset="55%" stopColor="#0F766E" />
                <stop offset="100%" stopColor="#0F172A" />
              </linearGradient>
            </defs>
            {/* Angular Titanium-Rimmed Shield */}
            <path
              d="M24 4.5L40 10.5V23.5C40 33.5 33.2 40.5 24 44C14.8 40.5 8 33.5 8 23.5V10.5L24 4.5Z"
              fill={`url(#hf-sh-${uid})`}
              stroke="#CBD5E1"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
            {/* Inner Mint Bevel */}
            <path
              d="M24 8.5L36 13V23C36 30.8 30.8 36.5 24 39.5C17.2 36.5 12 30.8 12 23V13L24 8.5Z"
              stroke="#2DD4BF"
              strokeWidth="1.5"
              fill="none"
              opacity="0.8"
            />
            {/* Disciplined Card Folding Downward */}
            <path
              d="M17 15.5H27.5L31 20V31.5H17V15.5Z"
              fill="#E2E8F0"
              stroke="#0F172A"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            {/* Folded Corner Flap */}
            <path d="M27.5 15.5V20H31Z" fill="#2DD4BF" stroke="#0F172A" strokeWidth="1.2" strokeLinejoin="round" />
            {/* Downward Disciplined Arrow */}
            <path
              d="M24 20.5V28.5M20.5 25.5L24 29L27.5 25.5"
              stroke="#0F766E"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );

      // ======================================================================
      // 7. 올인 승부사 (allin_winner_10) — Flaming chip tower + triangle ALL-IN mark
      //    Colors: Crimson Red (#EF4444) + Fire Orange (#F97316)
      // ======================================================================
      case 'allin_winner_10':
        return (
          <>
            <defs>
              <linearGradient id={`ai-fl-${uid}`} x1="24" y1="3" x2="24" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FDE047" />
                <stop offset="45%" stopColor="#F97316" />
                <stop offset="100%" stopColor="#EF4444" />
              </linearGradient>
            </defs>
            {/* Blazing Flame Silhouette */}
            <path
              d="M24 4C28 11 36 14 38 23.5C40 33 33.5 42.5 24 43.5C14.5 42.5 8 33 10 23.5C11.5 16.5 16 14 17.5 9.5C19 13 21.5 12 24 4Z"
              fill={`url(#ai-fl-${uid})`}
              stroke="#FCA5A5"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            {/* Stacked Poker Chip Tower */}
            <ellipse cx="24" cy="36.5" rx="10.5" ry="3.8" fill="#7F1D1D" stroke="#FEF08A" strokeWidth="1.6" />
            <ellipse cx="24" cy="31.5" rx="10.5" ry="3.8" fill="#991B1B" stroke="#FEF08A" strokeWidth="1.6" />
            <ellipse cx="24" cy="26.5" rx="10.5" ry="3.8" fill="#DC2626" stroke="#FEF08A" strokeWidth="1.6" />
            {/* Bold All-In Triangle Crest */}
            <path
              d="M24 12.5L32.5 25H15.5L24 12.5Z"
              fill="#FEF08A"
              stroke="#7F1D1D"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            <path d="M24 17.5V22" stroke="#991B1B" strokeWidth="2.4" strokeLinecap="round" />
          </>
        );

      // ======================================================================
      // 8. 테이블 학살자 (table_reaper) — Crossed twin reaper scythes behind Ruby Spade
      //    Colors: Blood Ruby (#E11D48) + Obsidian Dark Metal (#334155)
      // ======================================================================
      case 'table_reaper':
        return (
          <>
            <defs>
              <linearGradient id={`tr-sp-${uid}`} x1="16" y1="10" x2="32" y2="38" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FB7185" />
                <stop offset="55%" stopColor="#E11D48" />
                <stop offset="100%" stopColor="#881337" />
              </linearGradient>
            </defs>
            {/* Crossed Twin Scythe Shafts */}
            <path
              d="M10 42L37 11M38 42L11 11"
              stroke="#64748B"
              strokeWidth="3"
              strokeLinecap="round"
            />
            {/* Twin Curved Razor Scythe Blades */}
            <path
              d="M37 11C31 5 21 5 14 9C21 9 28 11 33 15Z"
              fill="#E2E8F0"
              stroke="#334155"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path
              d="M11 11C17 5 27 5 34 9C27 9 20 11 15 15Z"
              fill="#CBD5E1"
              stroke="#334155"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            {/* Center Blood-Ruby Spade */}
            <path
              d="M24 12C24 12 13 22 13 28.5C13 32.5 16 35 19.5 35C21.5 35 23 34 24 32.5C25 34 26.5 35 28.5 35C32 35 35 32.5 35 28.5C35 22 24 12 24 12Z"
              fill={`url(#tr-sp-${uid})`}
              stroke="#FFE4E6"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            <path d="M24 32L20.5 41H27.5L24 32Z" fill="#E11D48" stroke="#FFE4E6" strokeWidth="1.4" strokeLinejoin="round" />
          </>
        );

      // ======================================================================
      // 9. 불사조 (phoenix) — Spread-winged phoenix soaring above 1 surviving chip
      //    Colors: Vermilion Orange (#FB923C) + Solar Gold (#FBBF24)
      // ======================================================================
      case 'phoenix':
        return (
          <>
            <defs>
              <linearGradient id={`ph-wing-${uid}`} x1="6" y1="8" x2="42" y2="36" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FBBF24" />
                <stop offset="55%" stopColor="#FB923C" />
                <stop offset="100%" stopColor="#EA580C" />
              </linearGradient>
            </defs>
            {/* Surviving Ash Poker Chip Base */}
            <ellipse cx="24" cy="40" rx="9" ry="3.4" fill="#451A03" stroke="#FBBF24" strokeWidth="1.8" />
            <path d="M20 40H28" stroke="#FDE68A" strokeWidth="1.5" strokeLinecap="round" />
            {/* Spread Phoenix Wings */}
            <path
              d="M24 31C19 29 10 26 5 15C10 16 14 18 17 20C14 14 13 9 16 6C19 10 21 15 22 18L24 8L26 18C27 15 29 10 32 6C35 9 34 14 31 20C34 18 38 16 43 15C38 26 29 29 24 31Z"
              fill={`url(#ph-wing-${uid})`}
              stroke="#FEF08A"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
            {/* Tail Feather Plume */}
            <path d="M24 30L20.5 37.5L24 35.5L27.5 37.5L24 30Z" fill="#FBBF24" />
            {/* Glowing Phoenix Crest */}
            <circle cx="24" cy="14" r="2.2" fill="#FEF9C3" />
          </>
        );

      // ======================================================================
      // 10. 얼음 심장 (ice_heart) — Faceted frozen heart inside sharp frost crystal
      //     Colors: Frost Cyan (#67E8F9) + Glacier Blue (#0284C7)
      // ======================================================================
      case 'ice_heart':
        return (
          <>
            <defs>
              <linearGradient id={`ih-h-${uid}`} x1="12" y1="14" x2="36" y2="38" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#E0F2FE" />
                <stop offset="45%" stopColor="#67E8F9" />
                <stop offset="100%" stopColor="#0284C7" />
              </linearGradient>
            </defs>
            {/* Outer Sharp 6-Point Frost Crystal Frame */}
            <path
              d="M24 3.5L39.5 13V35L24 44.5L8.5 35V13L24 3.5Z"
              fill="rgba(12, 74, 110, 0.55)"
              stroke="#67E8F9"
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            {/* Crystal Spikes */}
            <path
              d="M24 3.5V9M24 39V44.5M8.5 13L13 15.5M39.5 13L35 15.5M8.5 35L13 32.5M39.5 35L35 32.5"
              stroke="#BAE6FD"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            {/* Faceted Angular Ice Heart */}
            <path
              d="M24 36.5L13 24.5L16.5 16L21.5 16L24 19.5L26.5 16L31.5 16L35 24.5L24 36.5Z"
              fill={`url(#ih-h-${uid})`}
              stroke="#FFFFFF"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
            {/* Geometric Ice Facet Lines */}
            <path d="M24 19.5V36.5M13 24.5H35" stroke="#0369A1" strokeWidth="1.2" opacity="0.55" />
          </>
        );

      // ======================================================================
      // 11. 연승 가도 (win_streak_3) — 3 soaring ascending chevrons with flame trails
      //     Colors: Scarlet Red (#F43F5E) + Bright Gold (#F59E0B)
      // ======================================================================
      case 'win_streak_3':
        return (
          <>
            <defs>
              <linearGradient id={`ws-g-${uid}`} x1="24" y1="6" x2="24" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FDE047" />
                <stop offset="50%" stopColor="#F59E0B" />
                <stop offset="100%" stopColor="#F43F5E" />
              </linearGradient>
            </defs>
            {/* Flame Thruster Trails */}
            <path
              d="M18 37L16 44L21 40L24 45L27 40L32 44L30 37Z"
              fill="#F43F5E"
              opacity="0.9"
            />
            {/* Bottom Chevron */}
            <path
              d="M10 35L24 25L38 35L35 39L24 31L13 39Z"
              fill="#F43F5E"
              stroke="#FDA4AF"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
            {/* Middle Chevron */}
            <path
              d="M10 25.5L24 15.5L38 25.5L35 29.5L24 21.5L13 29.5Z"
              fill={`url(#ws-g-${uid})`}
              stroke="#FDE68A"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            {/* Apex Gold Chevron */}
            <path
              d="M10 16L24 5.5L38 16L34.5 20L24 12L13.5 20Z"
              fill="#FBBF24"
              stroke="#FEF9C3"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          </>
        );

      // ======================================================================
      // 12. 풀하우스 장인 (hand_full_house) — 2-card roof over 3-card pillar house
      //     Colors: Warm Bronze (#D97706) + Amber Gold (#FCD34D)
      // ======================================================================
      case 'hand_full_house':
        return (
          <>
            <defs>
              <linearGradient id={`fh-roof-${uid}`} x1="6" y1="6" x2="42" y2="24" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FCD34D" />
                <stop offset="100%" stopColor="#D97706" />
              </linearGradient>
            </defs>
            {/* 3 Vertical Pillar Cards */}
            <rect x="10" y="22" width="8.5" height="19" rx="2" fill="#B45309" stroke="#FCD34D" strokeWidth="1.7" />
            <rect x="19.75" y="21" width="8.5" height="20" rx="2" fill="#D97706" stroke="#FEF08A" strokeWidth="1.8" />
            <rect x="29.5" y="22" width="8.5" height="19" rx="2" fill="#B45309" stroke="#FCD34D" strokeWidth="1.7" />
            {/* 2 Angled Roof Cards Forming Pitched House Gable */}
            <path
              d="M6.5 22.5L24 7.5L41.5 22.5L37.5 25.5L24 14L10.5 25.5Z"
              fill={`url(#fh-roof-${uid})`}
              stroke="#FEF3C7"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            {/* Center Gold Foundation Base & Heart Pip */}
            <rect x="8" y="40.5" width="32" height="3" rx="1.5" fill="#FCD34D" />
            <circle cx="24" cy="31" r="2.2" fill="#FEF3C7" />
          </>
        );

      // ======================================================================
      // 13. 포카드 헌터 (hand_quads) — 4 suits (♠♥♦♣) symmetric inside Diamond crest
      //     Colors: Royal Emerald (#059669) + Platinum Silver (#E2E8F0)
      // ======================================================================
      case 'hand_quads':
        return (
          <>
            <defs>
              <linearGradient id={`hq-bg-${uid}`} x1="6" y1="6" x2="42" y2="42" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#059669" />
                <stop offset="100%" stopColor="#064E3B" />
              </linearGradient>
            </defs>
            {/* Outer Platinum-Rimmed Square Diamond Frame */}
            <path
              d="M24 4L44 24L24 44L4 24Z"
              fill={`url(#hq-bg-${uid})`}
              stroke="#E2E8F0"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
            {/* 4-Way Quadrant Dividers */}
            <path d="M14 14L34 34M34 14L14 34" stroke="#A7F3D0" strokeWidth="1.3" opacity="0.65" />
            {/* Top: Spade */}
            <text x="24" y="17.5" textAnchor="middle" fill="#F8FAFC" fontSize="11" fontWeight="900">♠</text>
            {/* Right: Diamond */}
            <text x="34.5" y="28" textAnchor="middle" fill="#6EE7B7" fontSize="11" fontWeight="900">♦</text>
            {/* Bottom: Heart */}
            <text x="24" y="38.5" textAnchor="middle" fill="#FDA4AF" fontSize="11" fontWeight="900">♥</text>
            {/* Left: Club */}
            <text x="13.5" y="28" textAnchor="middle" fill="#E2E8F0" fontSize="11" fontWeight="900">♣</text>
            {/* Center Platinum Jewel */}
            <circle cx="24" cy="24" r="3.2" fill="#E2E8F0" stroke="#064E3B" strokeWidth="1.3" />
          </>
        );

      // ======================================================================
      // 14. 로열 블러드 (royal_blood) — Crowned Ace of Spades + Royal Fan Crest
      //     Colors: Imperial Gold (#F59E0B) + Velvet Royal Purple (#7C3AED)
      // ======================================================================
      case 'royal_blood':
        return (
          <>
            <defs>
              <linearGradient id={`rb-sp-${uid}`} x1="12" y1="14" x2="36" y2="42" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#9333EA" />
                <stop offset="60%" stopColor="#6D28D9" />
                <stop offset="100%" stopColor="#3B0764" />
              </linearGradient>
              <linearGradient id={`rb-gd-${uid}`} x1="10" y1="4" x2="38" y2="20" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FEF08A" />
                <stop offset="50%" stopColor="#F59E0B" />
                <stop offset="100%" stopColor="#D97706" />
              </linearGradient>
            </defs>
            {/* Fanned Royal Crest Rays */}
            <path
              d="M6 26L14 23M8 18L15 19M42 26L34 23M40 18L33 19"
              stroke="#F59E0B"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            {/* Golden Crown Sitting on Spade */}
            <path
              d="M14.5 14L17 6.5L21.5 10.5L24 5L26.5 10.5L31 6.5L33.5 14H14.5Z"
              fill={`url(#rb-gd-${uid})`}
              stroke="#FEF9C3"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            {/* Large Velvet Purple Spade Ace */}
            <path
              d="M24 14.5C24 14.5 11.5 24 11.5 31C11.5 35.5 15 38.5 19 38.5C21.2 38.5 22.8 37.3 24 35.6C25.2 37.3 26.8 38.5 29 38.5C33 38.5 36.5 35.5 36.5 31C36.5 24 24 14.5 24 14.5Z"
              fill={`url(#rb-sp-${uid})`}
              stroke="#F59E0B"
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            {/* Spade Stem */}
            <path d="M24 35.5L19.5 43.5H28.5L24 35.5Z" fill="#F59E0B" />
            {/* Gold "A" Emblem & Specular Glint */}
            <text
              x="24"
              y="32.5"
              textAnchor="middle"
              fill="#FEF08A"
              fontSize="11.5"
              fontWeight="900"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
            >
              A
            </text>
          </>
        );

      // ======================================================================
      // 15. 아레나 입문자 (first_ranked) — Arena shield with inlaid starter poker chip
      //     Colors: Clean Steel Blue (#60A5FA) + Silver (#94A3B8)
      // ======================================================================
      case 'first_ranked':
        return (
          <>
            <defs>
              <linearGradient id={`fr-sh-${uid}`} x1="8" y1="6" x2="40" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#1E3A8A" />
                <stop offset="100%" stopColor="#0F172A" />
              </linearGradient>
            </defs>
            {/* Heraldic Arena Shield */}
            <path
              d="M24 4.5L39.5 11V24.5C39.5 34 32.8 40.8 24 44C15.2 40.8 8.5 34 8.5 24.5V11L24 4.5Z"
              fill={`url(#fr-sh-${uid})`}
              stroke="#94A3B8"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
            {/* Center Starter Poker Chip */}
            <circle cx="24" cy="24" r="9.5" fill="#2563EB" stroke="#DBEAFE" strokeWidth="2.1" />
            <circle cx="24" cy="24" r="5" fill="#60A5FA" stroke="#0F172A" strokeWidth="1.2" />
            {/* Chip Edge Dashes */}
            <path
              d="M24 14.5V17.5M24 30.5V33.5M14.5 24H17.5M30.5 24H33.5"
              stroke="#F8FAFC"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </>
        );

      // ======================================================================
      // 16. 테이블 단골 (games_20) — Curved green felt + veteran chip stacks + star
      //     Colors: Classic Poker Felt Green (#16A34A) + Champagne Gold (#EAB308)
      // ======================================================================
      case 'games_20':
        return (
          <>
            <defs>
              <linearGradient id={`g20-f-${uid}`} x1="6" y1="24" x2="42" y2="44" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#16A34A" />
                <stop offset="100%" stopColor="#14532D" />
              </linearGradient>
            </defs>
            {/* Poker Table Felt Arc */}
            <path
              d="M5 33C11 27 37 27 43 33V38.5C43 41.5 34 44 24 44C14 44 5 41.5 5 38.5V33Z"
              fill={`url(#g20-f-${uid})`}
              stroke="#86EFAC"
              strokeWidth="1.9"
              strokeLinejoin="round"
            />
            {/* Left Chip Stack */}
            <ellipse cx="16.5" cy="32" rx="6.5" ry="2.4" fill="#15803D" stroke="#FDE047" strokeWidth="1.5" />
            <ellipse cx="16.5" cy="28" rx="6.5" ry="2.4" fill="#16A34A" stroke="#FDE047" strokeWidth="1.5" />
            {/* Right Taller Veteran Chip Stack */}
            <ellipse cx="30.5" cy="32" rx="6.5" ry="2.4" fill="#CA8A04" stroke="#FEF9C3" strokeWidth="1.5" />
            <ellipse cx="30.5" cy="28" rx="6.5" ry="2.4" fill="#EAB308" stroke="#FEF9C3" strokeWidth="1.5" />
            <ellipse cx="30.5" cy="24" rx="6.5" ry="2.4" fill="#FACC15" stroke="#FEF9C3" strokeWidth="1.5" />
            {/* Veteran Gold Star */}
            <path
              d="M24 5.5L26.2 10.6L31.7 11.1L27.5 14.7L28.8 20L24 17.2L19.2 20L20.5 14.7L16.3 11.1L21.8 10.6Z"
              fill="#EAB308"
              stroke="#FEF9C3"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
          </>
        );

      // ======================================================================
      // 17. 첫 트로피 (first_win) — First championship trophy cup + twin laurels
      //     Colors: Bright Gold (#FBBF24) + Warm Amber (#F59E0B)
      // ======================================================================
      case 'first_win':
        return (
          <>
            <defs>
              <linearGradient id={`fw-cup-${uid}`} x1="14" y1="8" x2="34" y2="36" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FEF08A" />
                <stop offset="55%" stopColor="#FBBF24" />
                <stop offset="100%" stopColor="#D97706" />
              </linearGradient>
            </defs>
            {/* Left & Right Laurel Branches */}
            <path
              d="M11 36C6.5 31 6 22 9.5 14M37 36C41.5 31 42 22 38.5 14"
              stroke="#F59E0B"
              strokeWidth="2.4"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M6.5 24L10 25M7.5 18L11 19.5M8.5 30L12 29.5M41.5 24L38 25M40.5 18L37 19.5M39.5 30L36 29.5"
              stroke="#FDE68A"
              strokeWidth="2"
              strokeLinecap="round"
            />
            {/* Trophy Handles */}
            <path
              d="M15 13H11.5C11.5 18.5 13.5 21.5 17 22M33 13H36.5C36.5 18.5 34.5 21.5 31 22"
              stroke="#FBBF24"
              strokeWidth="2.2"
              strokeLinecap="round"
              fill="none"
            />
            {/* Trophy Cup */}
            <path
              d="M15 10H33V19.5C33 25 29 29.5 24 29.5C19 29.5 15 25 15 19.5V10Z"
              fill={`url(#fw-cup-${uid})`}
              stroke="#FEF9C3"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            {/* Stem & Pedestal */}
            <path d="M24 29.5V36M17 36H31L32.5 41H15.5L17 36Z" fill="#D97706" stroke="#FEF08A" strokeWidth="1.6" strokeLinejoin="round" />
            {/* "1" Mark on Cup */}
            <text x="24" y="23" textAnchor="middle" fill="#78350F" fontSize="11.5" fontWeight="900">1</text>
          </>
        );

      // ======================================================================
      // 18. 주간 Top 100 (weekly_top_100) — Jeweled Crown + Laurel Champion Medal
      //     Colors: Champagne Gold (#FDE047) + Diamond White (#F8FAFC)
      // ======================================================================
      case 'weekly_top_100':
        return (
          <>
            <defs>
              <linearGradient id={`wt-gd-${uid}`} x1="8" y1="6" x2="40" y2="42" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#FFFFFF" />
                <stop offset="40%" stopColor="#FDE047" />
                <stop offset="100%" stopColor="#EAB308" />
              </linearGradient>
            </defs>
            {/* Outer Golden Laurel Wreath Circle */}
            <path
              d="M13 38.5C6.5 33.5 5 22.5 9.5 14.5M35 38.5C41.5 33.5 43 22.5 38.5 14.5"
              stroke="#FDE047"
              strokeWidth="2.6"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M6.5 26L10.5 26M7.5 19.5L11.5 21M9.5 33L13.5 31.5M41.5 26L37.5 26M40.5 19.5L36.5 21M38.5 33L34.5 31.5"
              stroke="#FEF9C3"
              strokeWidth="2"
              strokeLinecap="round"
            />
            {/* Champion Medallion Core */}
            <circle
              cx="24"
              cy="28"
              r="11.5"
              fill="#1E1B4B"
              stroke={`url(#wt-gd-${uid})`}
              strokeWidth="2.4"
            />
            {/* Jeweled Crown Topping the Medallion */}
            <path
              d="M14 17.5L16.5 8.5L21 13L24 6.5L27 13L31.5 8.5L34 17.5H14Z"
              fill={`url(#wt-gd-${uid})`}
              stroke="#F8FAFC"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            {/* Diamond Jewels */}
            <circle cx="24" cy="14" r="1.5" fill="#F8FAFC" />
            <circle cx="18.5" cy="14.5" r="1.2" fill="#38BDF8" />
            <circle cx="29.5" cy="14.5" r="1.2" fill="#F472B6" />
            {/* Crisp "100" Medallion Stamp */}
            <text
              x="24"
              y="32"
              textAnchor="middle"
              fill="#FEF9C3"
              fontSize="10.5"
              fontWeight="900"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
              letterSpacing="-0.5"
            >
              100
            </text>
          </>
        );

      default:
        return (
          <circle
            cx="24"
            cy="24"
            r="16"
            fill="#1E293B"
            stroke="#94A3B8"
            strokeWidth="2.4"
          />
        );
    }
  };

  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label={def?.name ?? badgeId}
      style={{
        filter: filterStyle,
        opacity: locked ? 0.48 : 1,
      }}
      className={`shrink-0 select-none ${className}`}
    >
      {renderArtwork()}
    </svg>
  );
}
