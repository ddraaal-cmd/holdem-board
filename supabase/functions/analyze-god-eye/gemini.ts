import {
  formatBetSizeKoreanSpeech,
  formatHandNameKoreanSpeech,
  formatHoleCardsKoreanSpeech,
  formatSingleCardKoreanSpeech,
  formatTablePosKoreanSpeech,
} from './cardSpeech.ts';
import { buildRuleBasedFallbackAiJson } from './fallback.ts';
import { formatGodEyeDisplayText } from './textProcessing.ts';
import type {
  GodEyeAiHighlight,
  GodEyeAiJson,
  GodEyeFallbackReason,
  GodEyeFactsJson,
} from './types.ts';

export const DEFAULT_GEMINI_MODEL = 'gemini-3-flash-preview';
export const GEMINI_TIMEOUT_MS = 28_000;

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

[절대 준수 규칙 — 한국어 예능 캐스터·성우 낭독 원칙]
1. 쉬운 일상어만 사용 (어려운 포커 전문 용어 절대 금지):
   - GTO, EV, 에쿼티, 레인지, 3-Bet, 4-Bet, C-Bet, 팟 오즈, 스퀴즈, 블로커, 폴라라이즈드, 넛 어드밴티지, ICM, VPIP 같은 전문 용어를 단 한 단어도 쓰지 마라.
   - 초보자도 듣자마자 웃으며 이해할 수 있는 일상 한국어(뻥카, 배짱 승부, 눈치 싸움, 끝까지 버티기, 한 방 뒤집기, 눈물의 패 접기)로 풀어라.
2. 카드·보드·블라인드·대결 읽기 (영문 코드·문양·하이픈·슬래시·콜론 절대 금지):
   - K♠ K♦, As Kd, AKs, 72o 같은 영문 카드 코드나 문양 기호(♠, ♥, ♦, ♣)를 절대 그대로 쓰지 마라.
   - 홀카드·보드·블라인드·대결 표기를 쓸 때 하이픈(-), 슬래시(/), 콜론(:) 기호를 절대 쓰지 말고, 처음부터 한국어 방송 대본 구어체로 작성하라 (예: '에이스 킹', '텐 나인 패', '에잇 포 패', '잭 에잇 조합', '에이스 텐', '킹 세븐 투 보드', '오십 대 백 블라인드', '일 대 일 대결').
   - 족보 역시 '킹 포켓', '에이스 포켓', '퀸 포켓', '에이스 원페어', '킹 트리플', '풀하우스'처럼 실제 캐스터가 소리 내어 읽는 자연스러운 한국어로만 표현하라.
   - 단, 화면 가독성을 위해 칩 수량('2,040칩', '500칩')과 퍼센트 등은 기존처럼 깔끔한 숫자로 써도 된다.
3. 포지션 약어 금지:
   - UTG, HJ, CO, BTN, SB, BB 같은 포지션 약어를 절대 쓰지 마라.
   - 닉네임 중심으로 말하되 자리 언급이 필요하면 '맨 앞자리', '가장 유리한 마지막 차례', '기본 판돈을 낸 자리'처럼 일상어로만 풀어써라.
4. 숫자·기호 낭독 최적화:
   - 소수점(예: 138.4%), 괄호 ( ), 화살표 ->, vs, 슬래시 / 같은 문어체 기호를 절대 쓰지 마라.
   - 베팅 크기는 '판돈의 절반 넘게', '판돈보다 훨씬 큰 승부수', '남은 칩을 전부 건 올인'처럼 귀에 쏙 들어오게 체감감 있게 표현하라.
5. 봇 언급 금지:
   - 'AI', '봇', '컴퓨터', '인공지능' 같은 단어를 절대 쓰지 말고, 모든 좌석을 동일한 참가자('{닉네임} 님')로 자연스럽게 중계하라.
6. 한국어 받침 조사 정확성:
   - 모든 문장에서 앞 단어의 받침(종성)에 맞게 한국어 조사(은/는, 이/가, 을/를, 으로/로)를 정확히 맞춰라.
   - 특히 '베팅', '올인', '턴', '프리플랍', '플랍', '팟', '칩', '스택', '블러핑', '쇼다운', '액션', '포지션'처럼 'ㄹ' 외의 받침이 있는 단어 뒤에는 반드시 '로'가 아니라 '으로'를 써라 (예: '간을 보는 베팅으로', '과감한 올인으로', '큰 팟으로').
7. 단독 감탄사·과도한 문장부호 금지 & 중계 리듬 & 스포일러 금지 & 팩트 엄수:
   - '와!', '우와!', '오!', '아!', '헉!', '크!' 같은 1~2음절 단독 감탄사는 TTS 음성 늘어짐을 유발하므로 절대 사용하지 마라. 대신 '엄청난 승부입니다,', '과감한 선택이네요.' 같은 자연스러운 중계형 표현으로 시작하라.
   - 물결표(~), 말줄임표(...), 연속 느낌표(!!)는 절대 사용하지 마라.
   - 느낌표(!)는 해설 전체에서 정말 결정적인 1~2곳에만 제한적으로 사용하고, 나머지 문장은 마침표(.)나 쉼표(,)로 깔끔하게 마무리하라.
   - 딱딱한 보고서식 '~했습니다' 반복을 피하고, 실제 예능 중계처럼 자연스러운 반전 호흡으로 생동감 있게 말하라.
   - 입력 JSON에 있는 닉네임, 카드, 족보, 칩, 폴드 시점, 얼음심장 저격 여부만 사용하고 없는 사실을 절대 지어내지 마라.
   - 각 명장면의 \`spoiler_teaser\`는 유저가 카드를 쪼이기 전에 보여줄 기대감 유발 한 줄이며, 숨겨진 카드의 정체(패 이름·숫자·족보)를 절대 미리 스포일러하지 마라.
8. 출력 구조 준수:
   - 중복되는 개인 코칭·점수·전략 조언 필드는 만들지 말고, 지정된 JSON 스키마만 출력하라.
   - \`highlights\` 배열에는 입력의 모든 \`highlight_id\`(\`h1\`, \`h2\`, ...)를 빠짐없이 1:1로 포함하라.
   - \`match_headline\`: 위트 있는 경기 한 줄 제목 (20자 내외)
   - \`match_one_liner\`: 경기 전체 흐름을 요약하는 예능 심판 한줄평 (1~2문장)
   - \`witty_title\`: 명장면 위트 소제목 (18자 내외)
   - \`commentary\`: 카드 공개 후 2~4문장의 찰진 예능 중계 해설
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

function formatStreetPromptSpeech(street: string | null): string | null {
  switch (street) {
    case 'preflop':
      return '첫 베팅 단계';
    case 'flop':
      return '플랍';
    case 'turn':
      return '턴';
    case 'river':
      return '리버';
    default:
      return null;
  }
}

/**
 * Converts `facts_json` into a clean Korean-narration prompt payload:
 * - Strips `is_bot` completely so Gemini never mentions AI/bots
 * - Pre-renders all hole cards, board cards, hand names, table positions, and bet sizes
 *   into spoken Korean so Gemini stays 100% faithful to voice-caster narration style.
 */
export function buildGeminiPromptPayload(facts: GodEyeFactsJson): Record<string, unknown> {
  const focusNickname = facts.match_summary.focus_player?.nickname ?? null;
  return {
    match_summary: {
      match_type: facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전',
      total_hands: facts.match_summary.total_hands,
      valid_hands: facts.match_summary.valid_hands,
      biggest_pot_hand_no: facts.match_summary.biggest_pot_hand_no,
      ...(focusNickname ? { focus_player_nickname: focusNickname } : {}),
      players: facts.match_summary.players.map((p) => ({
        nickname: p.nickname,
        final_rank: p.final_rank,
        lp_delta: p.lp_delta,
      })),
    },
    highlights: facts.highlights.map((h) => ({
      highlight_id: h.highlight_id,
      hand_no: h.hand_no,
      category_code: h.category_code,
      requester_participated: Boolean(h.requester_participated),
      pot_chips: Math.round(h.pot_size),
      is_showdown: h.is_showdown,
      board_cards_speech: h.board_cards.map(formatSingleCardKoreanSpeech),
      hero: {
        nickname: h.hero.nickname,
        seat_role: formatTablePosKoreanSpeech(h.hero.table_pos),
        hole_cards_speech: formatHoleCardsKoreanSpeech(h.hero.hole_cards),
        final_hand_speech: formatHandNameKoreanSpeech(h.hero.final_hand_name) || null,
        chip_delta: Math.round(h.hero.chip_delta),
      },
      villain: h.villain
        ? {
            nickname: h.villain.nickname,
            seat_role: formatTablePosKoreanSpeech(h.villain.table_pos),
            hole_cards_speech: formatHoleCardsKoreanSpeech(h.villain.hole_cards),
            final_hand_speech: formatHandNameKoreanSpeech(h.villain.final_hand_name) || null,
            folded_stage: formatStreetPromptSpeech(h.villain.folded_street),
          }
        : null,
      peel_targets: h.peel_targets.map((pt) => ({
        nickname: pt.nickname,
        hole_cards_speech: formatHoleCardsKoreanSpeech(pt.hole_cards),
        final_hand_speech: formatHandNameKoreanSpeech(pt.final_hand_name) || null,
        was_hidden_in_game: pt.was_hidden_in_game,
        role_label: pt.role_label,
      })),
      key_actions: h.key_actions.map((ka) => ({
        stage: formatStreetPromptSpeech(ka.street) ?? ka.street,
        nickname: ka.nickname,
        action: ka.action,
        chips: Math.round(ka.amount),
        bet_feeling:
          ka.action === 'bet' || ka.action === 'raise' || ka.action === 'all_in' || ka.is_all_in
            ? formatBetSizeKoreanSpeech(ka.pot_ratio_pct, ka.is_all_in)
            : null,
      })),
      winners: h.winners.map((w) => w.nickname),
      had_ice_heart_snipe: h.ice_heart_snipe_seats.length > 0,
    })),
  };
}

/**
 * Builds the exact user prompt text sent to Gemini, embedding the mandatory
 * Focus Player (coupon requester) hard rule across both solo and multiplayer matches.
 */
export function buildGeminiUserPromptText(facts: GodEyeFactsJson): string {
  const focusNickname = facts.match_summary.focus_player?.nickname?.trim() ?? '';
  const focusRuleBlock = focusNickname
    ? `\n\nFocus Player(쿠폰 사용 요청자): ${focusNickname}\n[개인 맞춤 복기 강제 규칙]\n이 리포트는 '${focusNickname}' 님이 쿠폰을 사용해 확인하는 개인 맞춤 복기다. 선정하는 명장면 3개 중 최소 2개 이상(가능하면 3개 모두)은 반드시 '${focusNickname}' 님이 팟에 적극 참여한 핸드(requester_participated: true)에서 선정하고, 경기 제목·한줄평·해설을 '${focusNickname}' 님 중심 서사로 찰지게 중계하라. 단, 요청자가 경기 전체에서 참여한 핸드가 2개 미만인 예외적인 경우에만 요청자 참여 핸드를 전부 포함하고 남는 자리를 테이블 최고 명장면으로 채워라.`
    : '';

  return `아래 경기 팩트 JSON을 바탕으로 실제 캐스터가 소리 내어 중계하는 한국어 예능 심판 해설 JSON을 작성해 줘.${focusRuleBlock}\n\n${JSON.stringify(
    buildGeminiPromptPayload(facts),
  )}`;
}

/**
 * Validates parsed Gemini JSON strictly against the required schema and 1:1 `highlight_id` coverage.
 * Server post-validation safeguard (Step 4-6):
 *   - Guarantees Base 3 highlights cover >= 2 requester-participated highlights whenever
 *     `facts.highlights` contains >= 2 requester-participated slots; if Gemini omitted a
 *     requester slot (prompt ignored), repairs that slot deterministically from the
 *     highest-scoring requester highlight rather than silently serving < 2 requester scenes.
 */
export function validateAndNormalizeAiJson(
  raw: unknown,
  facts: GodEyeFactsJson,
): GodEyeAiJson {
  if (!raw || typeof raw !== 'object') {
    throw new GeminiCommentaryError('AI_JSON_NOT_OBJECT', 'UNAVAILABLE');
  }
  const obj = raw as Record<string, unknown>;
  const matchHeadline =
    typeof obj.match_headline === 'string' ? formatGodEyeDisplayText(obj.match_headline.trim()) : '';
  const matchOneLiner =
    typeof obj.match_one_liner === 'string'
      ? formatGodEyeDisplayText(obj.match_one_liner.trim())
      : '';

  if (!matchHeadline || !matchOneLiner || !Array.isArray(obj.highlights)) {
    throw new GeminiCommentaryError('AI_JSON_MISSING_TOP_FIELDS', 'UNAVAILABLE');
  }

  const byId = new Map<string, GodEyeAiHighlight>();
  for (const item of obj.highlights) {
    if (!item || typeof item !== 'object') continue;
    const h = item as Record<string, unknown>;
    const id = typeof h.highlight_id === 'string' ? h.highlight_id.trim() : '';
    const wittyTitle =
      typeof h.witty_title === 'string' ? formatGodEyeDisplayText(h.witty_title.trim()) : '';
    const spoilerTeaser =
      typeof h.spoiler_teaser === 'string'
        ? formatGodEyeDisplayText(h.spoiler_teaser.trim())
        : '';
    const commentary =
      typeof h.commentary === 'string' ? formatGodEyeDisplayText(h.commentary.trim()) : '';
    const mvpReaction =
      typeof h.mvp_reaction === 'string' ? formatGodEyeDisplayText(h.mvp_reaction.trim()) : '';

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

  // Server post-validation: repair any requester highlight dropped by Gemini instead of allowing < 2
  const focusNickname = facts.match_summary.focus_player?.nickname ?? null;
  const base3Facts = facts.highlights.slice(0, 3);
  const expectedBase3RequesterCount = base3Facts.filter((f) => f.requester_participated).length;
  const matchedBase3RequesterCount = base3Facts.filter(
    (f) => f.requester_participated && byId.has(f.highlight_id),
  ).length;

  let fallbackById: Map<string, GodEyeAiHighlight> | null = null;
  if (
    focusNickname &&
    expectedBase3RequesterCount >= 2 &&
    matchedBase3RequesterCount < 2 &&
    byId.size > 0
  ) {
    const fb = buildRuleBasedFallbackAiJson(facts, 'UNAVAILABLE');
    fallbackById = new Map(fb.highlights.map((item) => [item.highlight_id, item]));
  }

  const orderedHighlights: GodEyeAiHighlight[] = [];
  for (const fact of facts.highlights) {
    const matched = byId.get(fact.highlight_id);
    if (matched) {
      orderedHighlights.push(matched);
      continue;
    }
    if (fallbackById && fact.requester_participated) {
      const repaired = fallbackById.get(fact.highlight_id);
      if (repaired) {
        orderedHighlights.push(repaired);
        continue;
      }
    }
    throw new GeminiCommentaryError(
      `AI_JSON_MISSING_HIGHLIGHT_${fact.highlight_id}`,
      'UNAVAILABLE',
    );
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
            text: buildGeminiUserPromptText(facts),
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
