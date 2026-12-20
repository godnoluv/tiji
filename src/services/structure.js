import * as ai from './ai/index.js';

export class StructureError extends Error {
  constructor(message, rawOutput) {
    super(message);
    this.name = 'StructureError';
    this.rawOutput = rawOutput;
  }
}

const REQUIRED = ['subject', 'questionType', 'stem'];

/** 题型枚举；未知值收敛为 other，否则按题型分层的相似度阈值会静默失配 */
export const QUESTION_TYPES = ['choice', 'fill', 'solution', 'short', 'other'];

function coerceRecognized(data) {
  const type = String(data?.questionType ?? '').toLowerCase();
  if (QUESTION_TYPES.includes(type)) return data;
  return { ...data, questionType: 'other' };
}

export function validate(s) {
  const errors = [];
  if (!s || typeof s !== 'object') return ['结果不是对象'];
  for (const k of REQUIRED) {
    if (!s[k] || !String(s[k]).trim()) errors.push(`缺少 ${k}`);
  }
  if (s.stem && String(s.stem).trim().length < 2) errors.push('题干过短');
  if (s.knowledgePoints && !Array.isArray(s.knowledgePoints)) errors.push('knowledgePoints 不是数组');
  return errors;
}

/** 保证解析足够详细：模型若仍只给结论/简短句，自动单独扩写，失败时保留原解析不阻塞入库。 */
async function ensureDetailedExplanations(data) {
  const targets = Array.isArray(data.questions) && data.questions.length ? data.questions : [data];
  for (const item of targets) {
    const originalLength = String(item?.explanation ?? '').trim().length;
    if (originalLength >= 160 && originalLength <= 800) continue;
    try {
      const detailed = await ai.explainQuestion({
        stem: item.stem,
        answer: item.answer,
        explanation: item.explanation,
        knowledgePoints: item.knowledgePoints,
      });
      if (String(detailed?.explanation ?? '').trim().length > String(item.explanation ?? '').trim().length) {
        item.explanation = detailed.explanation;
      }
    } catch {
      /* 详细解析扩写失败时保留识别原始解析，不把整张图判失败 */
    }
  }
  if (Array.isArray(data.questions) && data.questions.length) data.explanation = data.questions[0].explanation;
  return data;
}

/**
 * 按题号切分，取第一道题。
 * 用于"一图多题"和"结构化校验失败后的降级拆分"。
 */
export function splitFirstQuestion(stem) {
  if (!stem) return null;
  const text = String(stem).replace(/\r\n/g, '\n');
  const marker = /(?:^|\n)\s*(?:\d{1,2}\s*[.、．)]|[（(]\s*\d{1,2}\s*[)）]|第\s*\d{1,2}\s*题)/g;
  const hits = [...text.matchAll(marker)].map((m) => m.index ?? 0);
  const distinct = [...new Set(hits)];
  if (distinct.length < 2) return null;
  const first = text.slice(distinct[0], distinct[1]);
  const cleaned = first.replace(marker, '').trim();
  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * 识别 → 校验 → 重试一次 → 降级拆分 → 仍失败则抛 StructureError（保留原始输出）。
 * v2 §5.4
 */
export async function recognizeStructured(input) {
  const first = await ai.recognize(input);
  if (!validate(first).length) return { data: coerceRecognized(await ensureDetailedExplanations(first)), degraded: false, tries: 1 };

  const second = await ai.recognize(input);
  if (!validate(second).length) return { data: coerceRecognized(await ensureDetailedExplanations(second)), degraded: false, tries: 2 };

  const split = splitFirstQuestion(second.stem);
  if (split) {
    const patched = { ...second, stem: split, multiQuestionCount: second.multiQuestionCount ?? 2 };
    if (!validate(patched).length) return { data: coerceRecognized(await ensureDetailedExplanations(patched)), degraded: true, tries: 2 };
  }

  throw new StructureError(
    `结构化校验失败：${validate(second).join('；')}`,
    JSON.stringify({ first, second }, null, 2),
  );
}

export async function suggestCause(stem) {
  const { cause } = await ai.generateCause({ stem });
  return cause ?? null;
}
