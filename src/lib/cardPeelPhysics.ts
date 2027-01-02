export type CardPeelDirection =
  | 'bottom'
  | 'top'
  | 'left'
  | 'right'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-left'
  | 'top-right';

export const CARD_PEEL_THRESHOLD_PCT = 70;
export const CARD_PEEL_AUTO_COMPLETE_PCT = 96;
export const CARD_PEEL_TAP_MAX_PX = 8;
export const CARD_PEEL_DIRECTION_LOCK_PX = 10;
export const CARD_PEEL_DEFAULT_FULL_TRAVEL_PX = 162;

const INV_SQRT2 = Math.SQRT1_2;

/** Inward unit pull vector `(ux, uy)` for each of the 8 peel origins. */
export const PEEL_DIRECTION_VECTORS: Record<CardPeelDirection, readonly [number, number]> = {
  bottom: [0, -1],
  top: [0, 1],
  left: [1, 0],
  right: [-1, 0],
  'bottom-left': [INV_SQRT2, -INV_SQRT2],
  'bottom-right': [-INV_SQRT2, -INV_SQRT2],
  'top-left': [INV_SQRT2, INV_SQRT2],
  'top-right': [-INV_SQRT2, INV_SQRT2],
};

const ALL_PEEL_DIRECTIONS: readonly CardPeelDirection[] = [
  'bottom',
  'top',
  'left',
  'right',
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right',
];

/**
 * Picks the most natural peel origin from a single tap point `(nx, ny)` in `[0, 1]`
 * for the subtle corner-lift nudge feedback.
 */
export function resolveCornerHintDirection(nx: number, ny: number): CardPeelDirection {
  const clampedX = Math.max(0, Math.min(1, nx));
  const clampedY = Math.max(0, Math.min(1, ny));
  const isLeft = clampedX < 0.5;
  const isTop = clampedY < 0.5;
  if (isTop && isLeft) return 'top-left';
  if (isTop && !isLeft) return 'top-right';
  if (!isTop && isLeft) return 'bottom-left';
  return 'bottom-right';
}

/**
 * Resolves which of the 8 peel directions (4 edges + 4 corners) matches the user's
 * grab point `(nx, ny)` in `[0, 1]` and drag vector `(dx, dy)`.
 */
export function resolveCardPeelDirection(
  nx: number,
  ny: number,
  dx: number,
  dy: number,
): CardPeelDirection {
  const len = Math.hypot(dx, dy);
  if (len < 0.001) {
    return resolveCornerHintDirection(nx, ny);
  }

  const vx = dx / len;
  const vy = dy / len;
  const clampedX = Math.max(0, Math.min(1, nx));
  const clampedY = Math.max(0, Math.min(1, ny));

  const nearLeft = clampedX <= 0.34;
  const nearRight = clampedX >= 0.66;
  const nearTop = clampedY <= 0.36;
  const nearBottom = clampedY >= 0.64;

  let grabPreferred: CardPeelDirection | null = null;
  let grabBonus = 0;

  if ((nearLeft || nearRight) && (nearTop || nearBottom)) {
    grabPreferred = nearTop
      ? nearLeft
        ? 'top-left'
        : 'top-right'
      : nearLeft
        ? 'bottom-left'
        : 'bottom-right';
    grabBonus = 0.12;
  } else if (nearBottom && !nearLeft && !nearRight) {
    grabPreferred = 'bottom';
    grabBonus = 0.08;
  } else if (nearTop && !nearLeft && !nearRight) {
    grabPreferred = 'top';
    grabBonus = 0.08;
  } else if (nearLeft && !nearTop && !nearBottom) {
    grabPreferred = 'left';
    grabBonus = 0.08;
  } else if (nearRight && !nearTop && !nearBottom) {
    grabPreferred = 'right';
    grabBonus = 0.08;
  }

  let bestDir: CardPeelDirection = 'bottom-right';
  let bestScore = -Infinity;

  for (const dir of ALL_PEEL_DIRECTIONS) {
    const [ux, uy] = PEEL_DIRECTION_VECTORS[dir];
    const dot = vx * ux + vy * uy;
    const bonus = dir === grabPreferred && dot > 0.45 ? grabBonus : 0;
    const score = dot + bonus;
    if (score > bestScore) {
      bestScore = score;
      bestDir = dir;
    }
  }

  return bestDir;
}

/**
 * Projects `(dx, dy)` onto the chosen peel direction axis and applies a weighty,
 * non-linear early-stage resistance curve (0..45% suspense zone, ~162px full travel,
 * 70% reveal threshold around ~125px).
 */
export function computeWeightedPeelPct(
  dx: number,
  dy: number,
  direction: CardPeelDirection,
  fullTravelPx = CARD_PEEL_DEFAULT_FULL_TRAVEL_PX,
): number {
  const [ux, uy] = PEEL_DIRECTION_VECTORS[direction];
  const projectedPx = dx * ux + dy * uy;
  if (projectedPx <= 0) return 0;

  const span = Math.max(120, fullTravelPx);
  const raw = Math.max(0, Math.min(1, projectedPx / span));
  // Non-linear early tension (exponent 1.35): heavy 0~45% suspense, smooth release past spine
  const eased = Math.pow(raw, 1.35);
  return Math.max(0, Math.min(100, Math.round(eased * 1000) / 10));
}

export interface PeelVisualGeometry {
  coverClipPath: string;
  flapClipPath: string | null;
  flapGradient: string;
  shadowClipPath: string | null;
  shadowGradient: string;
  isCorner: boolean;
}

type Pt = readonly [number, number];

function fmt(n: number): string {
  return `${Math.max(0, Math.min(100, n)).toFixed(2)}%`;
}

function toPolygon(pts: readonly Pt[]): string {
  return `polygon(${pts.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(', ')})`;
}

function mirrorCornerPoint(pt: Pt, dir: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'): Pt {
  const [x, y] = pt;
  switch (dir) {
    case 'top-left':
      return [x, y];
    case 'top-right':
      return [100 - x, y];
    case 'bottom-left':
      return [x, 100 - y];
    case 'bottom-right':
      return [100 - x, 100 - y];
  }
}

const DIRECTION_GRADIENT_ANGLES: Record<CardPeelDirection, number> = {
  bottom: 0,
  'bottom-left': 45,
  left: 90,
  'top-left': 135,
  top: 180,
  'top-right': 225,
  right: 270,
  'bottom-right': 315,
};

/**
 * Builds synchronized CSS polygon masks & directional shading for:
 * 1) unpeeled card-back cover,
 * 2) curled-over underside back flap, and
 * 3) crease drop shadow cast onto the newly uncovered card face.
 */
export function buildPeelVisualGeometry(
  peelPct: number,
  direction: CardPeelDirection,
): PeelVisualGeometry {
  const c = Math.max(0, Math.min(100, peelPct));
  const angle = DIRECTION_GRADIENT_ANGLES[direction];
  const reverseAngle = (angle + 180) % 360;

  const flapGradient = `linear-gradient(${angle}deg, #041014 0%, #0d2b32 22%, #244b4d 48%, #8f805c 58%, #16373f 78%, #07191f 100%)`;
  const shadowGradient = `linear-gradient(${reverseAngle}deg, rgba(0, 0, 0, 0.72) 0%, rgba(0, 0, 0, 0.28) 52%, rgba(0, 0, 0, 0) 100%)`;

  const isCorner =
    direction === 'top-left' ||
    direction === 'top-right' ||
    direction === 'bottom-left' ||
    direction === 'bottom-right';

  if (c <= 0.1) {
    return {
      coverClipPath: 'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)',
      flapClipPath: null,
      flapGradient,
      shadowClipPath: null,
      shadowGradient,
      isCorner,
    };
  }

  // 4 Edge Peels
  if (!isCorner) {
    const flapDepth = Math.min(c * 0.48, Math.max(3, (100 - c) * 0.85), 25);
    const shDepth = Math.min(16, 4 + c * 0.14);

    if (direction === 'bottom') {
      const y = 100 - c;
      return {
        coverClipPath: toPolygon([[0, 0], [100, 0], [100, y], [0, y]]),
        flapClipPath: toPolygon([[0, y - flapDepth], [100, y - flapDepth], [100, y], [0, y]]),
        flapGradient,
        shadowClipPath: toPolygon([[0, y], [100, y], [100, y + shDepth], [0, y + shDepth]]),
        shadowGradient,
        isCorner: false,
      };
    }

    if (direction === 'top') {
      const y = c;
      return {
        coverClipPath: toPolygon([[0, y], [100, y], [100, 100], [0, 100]]),
        flapClipPath: toPolygon([[0, y], [100, y], [100, y + flapDepth], [0, y + flapDepth]]),
        flapGradient,
        shadowClipPath: toPolygon([[0, y - shDepth], [100, y - shDepth], [100, y], [0, y]]),
        shadowGradient,
        isCorner: false,
      };
    }

    if (direction === 'right') {
      const x = 100 - c;
      return {
        coverClipPath: toPolygon([[0, 0], [x, 0], [x, 100], [0, 100]]),
        flapClipPath: toPolygon([[x - flapDepth, 0], [x, 0], [x, 100], [x - flapDepth, 100]]),
        flapGradient,
        shadowClipPath: toPolygon([[x, 0], [x + shDepth, 0], [x + shDepth, 100], [x, 100]]),
        shadowGradient,
        isCorner: false,
      };
    }

    // 'left'
    const x = c;
    return {
      coverClipPath: toPolygon([[x, 0], [100, 0], [100, 100], [x, 100]]),
      flapClipPath: toPolygon([[x, 0], [x + flapDepth, 0], [x + flapDepth, 100], [x, 100]]),
      flapGradient,
      shadowClipPath: toPolygon([[x - shDepth, 0], [x, 0], [x, 100], [x - shDepth, 100]]),
      shadowGradient,
      isCorner: false,
    };
  }

  // 4 Corner Diagonal Peels (canonical 'top-left', mirrored to exact corner)
  const d = (c / 100) * 185;
  const sh = Math.min(14, 3.5 + c * 0.11);

  let coverPts: Pt[];
  let flapPts: Pt[];
  let shadowPts: Pt[];

  if (d <= 100) {
    const tip = Math.min(98, d * 0.76);
    coverPts = [
      [d, 0],
      [100, 0],
      [100, 100],
      [0, 100],
      [0, d],
    ];
    flapPts = [
      [d, 0],
      [tip, tip],
      [0, d],
    ];
    shadowPts = [
      [d, 0],
      [0, d],
      [0, Math.max(0, d - sh)],
      [Math.max(0, d - sh), 0],
    ];
  } else {
    const tail = Math.min(100, d - 100);
    const lip = Math.min(26, Math.max(0, (100 - tail) * 0.62));
    coverPts = [
      [100, tail],
      [100, 100],
      [tail, 100],
    ];
    flapPts = [
      [100, tail],
      [100, Math.min(100, tail + lip)],
      [Math.min(100, tail + lip), 100],
      [tail, 100],
    ];
    shadowPts = [
      [100, tail],
      [tail, 100],
      [Math.max(0, tail - sh), 100],
      [100, Math.max(0, tail - sh)],
    ];
  }

  const m = (pts: Pt[]) => pts.map((p) => mirrorCornerPoint(p, direction));
  return {
    coverClipPath: toPolygon(m(coverPts)),
    flapClipPath: toPolygon(m(flapPts)),
    flapGradient,
    shadowClipPath: toPolygon(m(shadowPts)),
    shadowGradient,
    isCorner: true,
  };
}
