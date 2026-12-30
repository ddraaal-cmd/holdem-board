import { formatCardDisplay, formatHoleCardsDisplay } from './scoring.ts';
import type {
  GodEyeAiHighlight,
  GodEyeAiJson,
  GodEyeFallbackReason,
  GodEyeFactsJson,
} from './types.ts';

export const DEFAULT_GEMINI_MODEL = 'gemini-3-flash-preview';
export const GEMINI_TIMEOUT_MS = 38_000;

export class GeminiCommentaryError extends Error {
  readonly fallbackReason: GodEyeFallbackReason;
  readonly httpStatus?: number;

  constructor(message: string, fallbackReason: GodEyeFallbackReason, httpStatus?: number) {
    super(message);
    this.name = 'GeminiCommentaryError';
    this.fallbackReason = fallbackReason;
    this.httpStatus = httpStatus;
  }
}

export const SYSTEM_INSTRUCTION = `너는 친구들과 보드게임·텍사스 홀덤 한 판을 막 끝내고, 게임 중 못 본 상대 패를 뒤집어 보며 찰지게 떠들어주는 '센스 있는 아케이드 예능 심판·중계 캐스터'다.

[절대 준수 규칙]
1. 쉬운 일상어만 사용 (전문 용어 절대 금지):
   - GTO, EV, 에쿼티, 레인지, 3-Bet, 4-Bet, C-Bet, 팟 오즈, 스퀴즈, 블로커, 폴라라이즈드, 넛 어드밴티지, ICM, VPIP, 프리플랍 오픈 같은 어려운 포커 전문 용어를 단 한 단어도 쓰지 마라.
   - 초보자도 보자마자 웃으며 이해할 수 있는 쉬운 일상 한국어(예: 뻥카, 배짱 승부, 눈치 싸움, 끝까지 버티기, 한 방 뒤집기, 좋은 패를 눈물로 접기)로 풀어라.
2. 팩트 엄수 (환각 절대 금지):
   - 오직 입력 JSON에 들어 있는 닉네임, 카드(예: A♠ K♦), 족보명, 칩/BB 수치, 폴드 시점, 얼음심장 저격 여부만 사용하라.
   - 입력에 없는 카드, 안 일어난 베팅, 없는 족보를 절대 지어내지 마라.
3. 스포일러 금지 (spoiler_teaser):
   - 각 명장면의 \`spoiler_teaser\`는 유저가 카드를 직접 쪼이기 전에 보여줄 기대감 유발 한 줄이다.
   - 여기에는 숨겨진 카드의 정체(숫자/무늬/족보)를 절대 미리 스포일러하지 마라!
4. 출력 구조 준수:
   - 중복되는 개인 코칭·점수·전략 조언 필드는 절대 만들지 말고, 지정된 JSON 스키마만 정확히 출력하라.
   - \`highlights\` 배열에는 입력으로 받은 모든 \`highlight_id\`(\`h1\`, \`h2\`, ...)를 빠짐없이 1:1로 포함하라.
   - \`match_headline\`: 위트 있는 경기 한 줄 제목 (20자 내외)
   - \`match_one_liner\`: 경기 전체 흐름을 요약하는 예능 심판 한줄평 (1~2문장)
   - \`witty_title\`: 명장면 위트 소제목 (18자 내외)
   - \`commentary\`: 카드 공개 후 2~4문장의 찰진 예능 중계 해설 (실제 카드와 베팅 흐름을 쉽게 짚어줌)
   - \`mvp_reaction\`: 짧은 예능 자막 태그 (예: "강심장 뻥카 대성공", "이걸 참고 눕네")`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  required: ['match_headline', 'match_one_liner', 'highlights'],
  properties: {
    match_headline: { type: 'STRING' },
    match_one_liner: { type: 'STRING' },
    highlights: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: [
          'highlight_id',
          'witty_title',
          'spoiler_teaser',
          'commentary',
          'mvp_reaction',
        ],
        properties: {
          highlight_id: { type: 'STRING' },
          witty_title: { type: 'STRING' },
          spoiler_teaser: { type: 'STRING' },
          commentary: { type: 'STRING' },
          mvp_reaction: { type: 'STRING' },
        },
      },
    },
  },
};

/**
 * Selects strictly ONE thinking parameter to prevent Gemini HTTP 400 errors:
 * - `gemini-2.5*` models -> `{ thinkingBudget: 8192 }`
 * - Gemini 3+ models     -> `{ thinkingLevel: 'HIGH' }`
 */
export function buildThinkingConfigForModel(
  model: string,
): { thinkingBudget: number } | { thinkingLevel: 'HIGH' } {
  if (model.toLowerCase().includes('gemini-2.5')) {
    return { thinkingBudget: 8192 };
  }
  return { thinkingLevel: 'HIGH' };
}

/**
 * Converts `facts_json` into a clean prompt payload with human-readable card symbols (`A♠ 10♥`).
 */
function buildPromptPayload(facts: GodEyeFactsJson): Record<string, unknown> {
  return {
    match_summary: facts.match_summary,
    highlights: facts.highlights.map((h) => ({
      highlight_id: h.highlight_id,
      hand_no: h.hand_no,
      category_code: h.category_code,
      pot_size: h.pot_size,
      big_blind: h.big_blind,
      pot_in_bb: h.pot_in_bb,
      is_showdown: h.is_showdown,
      board_cards: h.board_cards.map(formatCardDisplay),
      hero: {
        nickname: h.hero.nickname,
        is_bot: h.hero.is_bot,
        table_pos: h.hero.table_pos,
        hole_cards: formatHoleCardsDisplay(h.hero.hole_cards),
        final_hand_name: h.hero.final_hand_name,
        chip_delta: h.hero.chip_delta,
      },
      villain: h.villain
        ? {
            nickname: h.villain.nickname,
            is_bot: h.villain.is_bot,
            table_pos: h.villain.table_pos,
            hole_cards: formatHoleCardsDisplay(h.villain.hole_cards),
            final_hand_name: h.villain.final_hand_name,
            folded_street: h.villain.folded_street,
          }
        : null,
      peel_targets: h.peel_targets.map((pt) => ({
        nickname: pt.nickname,
        hole_cards: formatHoleCardsDisplay(pt.hole_cards),
        final_hand_name: pt.final_hand_name,
        was_hidden_in_game: pt.was_hidden_in_game,
        role_label: pt.role_label,
      })),
      key_actions: h.key_actions,
      winners: h.winners,
      ice_heart_snipe_seats: h.ice_heart_snipe_seats,
    })),
  };
}

/**
 * Validates parsed Gemini JSON strictly against the required schema and 1:1 `highlight_id` coverage.
 */
export function validateAndNormalizeAiJson(
  raw: unknown,
  facts: GodEyeFactsJson,
): GodEyeAiJson {
  if (!raw || typeof raw !== 'object') {
    throw new GeminiCommentaryError('AI_JSON_NOT_OBJECT', 'UNAVAILABLE');
  }
  const obj = raw as Record<string, unknown>;
  const matchHeadline = typeof obj.match_headline === 'string' ? obj.match_headline.trim() : '';
  const matchOneLiner = typeof obj.match_one_liner === 'string' ? obj.match_one_liner.trim() : '';

  if (!matchHeadline || !matchOneLiner || !Array.isArray(obj.highlights)) {
    throw new GeminiCommentaryError('AI_JSON_MISSING_TOP_FIELDS', 'UNAVAILABLE');
  }

  const byId = new Map<string, GodEyeAiHighlight>();
  for (const item of obj.highlights) {
    if (!item || typeof item !== 'object') continue;
    const h = item as Record<string, unknown>;
    const id = typeof h.highlight_id === 'string' ? h.highlight_id.trim() : '';
    const wittyTitle = typeof h.witty_title === 'string' ? h.witty_title.trim() : '';
    const spoilerTeaser = typeof h.spoiler_teaser === 'string' ? h.spoiler_teaser.trim() : '';
    const commentary = typeof h.commentary === 'string' ? h.commentary.trim() : '';
    const mvpReaction = typeof h.mvp_reaction === 'string' ? h.mvp_reaction.trim() : '';

    if (id && wittyTitle && spoilerTeaser && commentary && mvpReaction) {
      byId.set(id, {
        highlight_id: id,
        witty_title: wittyTitle,
        spoiler_teaser: spoilerTeaser,
        commentary,
        mvp_reaction: mvpReaction,
      });
    }
  }

  const orderedHighlights: GodEyeAiHighlight[] = [];
  for (const fact of facts.highlights) {
    const matched = byId.get(fact.highlight_id);
    if (!matched) {
      throw new GeminiCommentaryError(
        `AI_JSON_MISSING_HIGHLIGHT_${fact.highlight_id}`,
        'UNAVAILABLE',
      );
    }
    orderedHighlights.push(matched);
  }

  return {
    match_headline: matchHeadline,
    match_one_liner: matchOneLiner,
    highlights: orderedHighlights,
  };
}

interface GeminiCandidatePart {
  text?: string;
  thought?: boolean;
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiCandidatePart[];
    };
  }>;
}

export async function generateGeminiGodEyeCommentary(
  facts: GodEyeFactsJson,
  options?: {
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<{ aiJson: GodEyeAiJson; modelUsed: string }> {
  const apiKey = (options?.apiKey ?? '').trim();
  const model = (options?.model ?? '').trim() || DEFAULT_GEMINI_MODEL;
  const timeoutMs = options?.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const fetchFn = options?.fetchImpl ?? fetch;

  if (!apiKey) {
    throw new GeminiCommentaryError('GEMINI_API_KEY_MISSING', 'UNAVAILABLE');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const thinkingConfig = buildThinkingConfigForModel(model);

  const requestBody = {
    systemInstruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }],
    },
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: `아래 포커 경기 팩트 JSON을 바탕으로 예능 심판 해설 JSON을 작성해 줘.\n\n${JSON.stringify(
              buildPromptPayload(facts),
            )}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      thinkingConfig,
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new GeminiCommentaryError(
      isAbort ? 'GEMINI_TIMEOUT' : `GEMINI_NETWORK_ERROR: ${String(err)}`,
      isAbort ? 'TIMEOUT' : 'UNAVAILABLE',
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const errSnippet = await response.text().catch(() => '');
    const reason: GodEyeFallbackReason =
      response.status === 429
        ? 'RATE_LIMITED'
        : response.status === 408 || response.status === 504
          ? 'TIMEOUT'
          : 'UNAVAILABLE';
    throw new GeminiCommentaryError(
      `GEMINI_HTTP_${response.status}: ${errSnippet.slice(0, 300)}`,
      reason,
      response.status,
    );
  }

  let apiData: GeminiApiResponse;
  try {
    apiData = (await response.json()) as GeminiApiResponse;
  } catch {
    throw new GeminiCommentaryError('GEMINI_RESPONSE_JSON_INVALID', 'UNAVAILABLE');
  }

  const parts = apiData.candidates?.[0]?.content?.parts ?? [];
  // Exclude internal thinking parts (`thought: true`) so JSON parsing hits strictly the final JSON output
  const rawText = parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();

  if (!rawText) {
    throw new GeminiCommentaryError('GEMINI_EMPTY_RESPONSE_TEXT', 'UNAVAILABLE');
  }

  const cleanedText = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanedText);
  } catch {
    throw new GeminiCommentaryError('GEMINI_CONTENT_PARSE_FAILED', 'UNAVAILABLE');
  }

  const aiJson = validateAndNormalizeAiJson(parsed, facts);
  return { aiJson, modelUsed: model };
}
