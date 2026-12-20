/**
 * 学情分拣的自动二分底线。
 *
 * 目标是人只要拍照，系统必须给出一个可执行安排，不把「证据不足」丢回给人：
 *   write 自己写
 *   copy  可直接抄答案
 *
 * 「抄答案」只用于节省重复劳动：同类题已经练到一定量且明显熟练，或题目过于基础、
 * 直接套结论/公式，继续写只是在耗时间。难题、新题、薄弱题、本次做错的题都应自己思考。
 * AI 可以识别“过于基础”的具体学科表述；失败时由本函数保守兜底。
 */

export const TRIAGE_ACTIONS = ['write', 'copy'];

export const TRIAGE_ACTION_TEXT = {
  write: '自己写',
  copy: '可直接抄答案',
};

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function normalizeEvidence(raw) {
  const same = raw?.same ?? {};
  const knowledge = raw?.knowledge ?? {};
  return {
    same: { correct: count(same.correct), wrong: count(same.wrong) },
    knowledge: { correct: count(knowledge.correct), wrong: count(knowledge.wrong) },
    causes: Array.isArray(raw?.causes)
      ? raw.causes
          .filter((item) => item && String(item.cause ?? '').trim())
          .map((item) => ({ cause: String(item.cause).trim().slice(0, 30), count: count(item.count) }))
          .filter((item) => item.count > 0)
      : [],
  };
}

function clampConfidence(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(0.98, Math.max(0.5, n)) : fallback;
}

export function ruleBasedJudgement(raw) {
  // 新调用传 { evidence, current, questionType, stem }；旧调用直接传 evidence 也兼容。
  const wrapped = raw && typeof raw === 'object' && ('evidence' in raw || 'current' in raw);
  const context = wrapped ? raw : { evidence: raw, current: raw?.current, questionType: raw?.questionType, stem: raw?.stem };
  const e = normalizeEvidence(context.evidence ?? raw);
  const current = context.current ?? {};
  const knowledgeAttempts = e.knowledge.correct + e.knowledge.wrong;

  // 1. 已经练熟同类题：答对达到一定量且正确明显多于错误，才允许把时间省给真正的难题。
  const practicedEnough = e.knowledge.correct >= 3 && e.knowledge.correct >= e.knowledge.wrong * 2;
  const sameMastered = e.same.correct >= 3 && e.same.wrong === 0;
  if ((practicedEnough || sameMastered) && current.status !== 'wrong') {
    return {
      action: 'copy',
      confidence: clampConfidence(0.78 + Math.min(0.12, e.knowledge.correct * 0.02), 0.84),
      reason: `同类题已经练熟（同知识点答对 ${e.knowledge.correct} 次、答错 ${e.knowledge.wrong} 次），这道题是可省掉的重复劳动，可以直接抄答案，把时间留给需要思考的题。`,
    };
  }

  // 2. 本次做错或正确率还不稳，是需要想清楚的地方，不是抄答案的理由。
  if (current.status === 'wrong' || (knowledgeAttempts > 0 && e.knowledge.wrong >= e.knowledge.correct)) {
    return {
      action: 'write',
      confidence: 0.88,
      reason:
        current.status === 'wrong'
          ? '这次作答被判错，说明这道题还需要自己想清楚；不要用抄答案跳过思考，先独立重做，再对照已有答案检查。'
          : '同类题以往错误不少于正确，说明方法还没练稳；这道题应自己思考，不能用抄答案回避薄弱点。',
    };
  }

  // 3. 过于基础的短选择/填空：继续写主要是机械抄写，可以直接抄标准答案省时间。
  const type = String(context.questionType ?? '').toLowerCase();
  const stem = String(context.stem ?? '').trim();
  if ((type === 'choice' || type === 'fill') && [...stem].length <= 42 && current.status !== 'wrong') {
    return {
      action: 'copy',
      confidence: 0.7,
      reason: '这是很短的基础选择/填空题，通常直接辨认或套结论即可；机械写答案价值不高，可以直接抄标准答案，把时间留给需要思考的题。',
    };
  }

  // 4. 其他情况默认自己思考：难题、新题、长步骤题更需要独立思考，不能因为难就抄。
  return {
    action: 'write',
    confidence: current.status === 'correct' ? 0.86 : 0.78,
    reason:
      current.status === 'correct'
        ? '这次已经做对，但同类题还没到可以省掉的重复量，而且题目仍值得独立思考；请自己写一遍巩固。'
        : '这道题还没有足够的同类练习证明已练熟，也不属于可直接套结论的过基础题；越是有难度、需要多想几步，越应该自己写，不能因为难就抄答案。',
  };
}
