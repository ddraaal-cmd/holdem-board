interface ArenaStageRingsProps {
  variant?: 'lobby' | 'waiting' | 'modal';
}

/**
 * Independent decorative Mind Sports arena backdrop layer (`z-0`, strictly non-interactive).
 * Renders the top emerald-teal spotlight + 4 crisp 1px architectural concentric arena rings
 * with progressive outward opacity attenuation (`0.14 -> 0.10 -> 0.06 -> 0.035`).
 */
export function ArenaStageRings({ variant = 'lobby' }: ArenaStageRingsProps) {
  const ringCenterClass =
    variant === 'lobby'
      ? 'arena-rings-center-lobby'
      : variant === 'modal'
        ? 'top-1/2'
        : 'top-[44%]';

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none select-none absolute inset-0 overflow-hidden z-0"
    >
      {/* Top-Center Emerald + Deep Teal Arena Spotlight */}
      <div className="arena-stage-spotlight absolute inset-0 pointer-events-none select-none" />

      {/* Subtle Center Radial Ambient Falloff (zero harsh neon) */}
      <div
        className={`absolute left-1/2 -translate-x-1/2 -translate-y-1/2 w-[420px] h-[420px] rounded-full pointer-events-none select-none ${ringCenterClass}`}
        style={{
          background:
            'radial-gradient(circle, rgba(16, 185, 129, 0.065) 0%, rgba(13, 55, 62, 0.035) 45%, transparent 72%)',
        }}
      />

      {/* Precision 1px Architectural Concentric Arena Rings (true 1:1 circles at every aspect ratio) */}
      <svg
        width="920"
        height="920"
        viewBox="0 0 920 920"
        fill="none"
        className={`absolute left-1/2 -translate-x-1/2 -translate-y-1/2 max-w-none pointer-events-none select-none ${ringCenterClass}`}
      >
        {/* Ring 1 (Innermost — frames the 3D tier card / waiting focal stage) */}
        <circle
          cx="460"
          cy="460"
          r="108"
          stroke="rgba(52, 211, 153, 0.14)"
          strokeWidth="1"
        />

        {/* Ring 2 (Mid-inner — fits cleanly inside 375px mobile width) */}
        <circle
          cx="460"
          cy="460"
          r="172"
          stroke="rgba(52, 211, 153, 0.10)"
          strokeWidth="1"
        />

        {/* Subtle 4-point architectural drafting ticks on Ring 2 */}
        <g stroke="rgba(52, 211, 153, 0.13)" strokeWidth="1">
          <line x1="460" y1="284" x2="460" y2="292" />
          <line x1="460" y1="628" x2="460" y2="636" />
          <line x1="284" y1="460" x2="292" y2="460" />
          <line x1="628" y1="460" x2="636" y2="460" />
        </g>

        {/* Ring 3 (Mid-outer — sweeping arcs behind top HUD and bottom dock) */}
        <circle
          cx="460"
          cy="460"
          r="254"
          stroke="rgba(52, 211, 153, 0.06)"
          strokeWidth="1"
        />

        {/* Ring 4 (Outermost arena horizon — visible on tall mobile & desktop) */}
        <circle
          cx="460"
          cy="460"
          r="356"
          stroke="rgba(52, 211, 153, 0.035)"
          strokeWidth="1"
        />
      </svg>
    </div>
  );
}
