import { one, all, run } from '../db/index.js';
import { newId, nowIso } from '../domain/ids.js';
import { normalizeStem, stemPrefix } from '../domain/normalize.js';
import { dice } from '../domain/similarity.js';
import { config, thresholdFor } from '../config.js';
import { createQuestion, addQuestionFlags } from './questions.js';
import { createReviewItem } from './review.js';
import * as ai from './ai/index.js';

export function findExact(db, subjectId, normalized) {
  return one(
    db,
    'SELECT * FROM questions WHERE subject_id = ? AND stem_normalized = ?',
    subjectId,
    normalized,
  );
}

/**
 * 相似度预筛：同科目内、按题型分层阈值、取 Top-N。
 * 骨架期线性扫描（LIMIT 收敛），后续可换倒排/前缀索引。
 */
export function preselect(db, { subjectId, stem, questionType }) {
  const norm = normalizeStem(stem);
  const threshold = thresholdFor(questionType);
  const rows = all(
    db,
    `SELECT id, stem, stem_normalized
       FROM questions
      WHERE subject_id = ? AND status != 'invalid'
      ORDER BY updated_at DESC
      LIMIT ?`,
    subjectId,
    config.ai.preselectScanLimit,
  );

  const scored = [];
  for (const row of rows) {
    if (row.stem_normalized === norm) continue;
    const score = dice(norm, row.stem_normalized);
    if (score >= threshold) {
      scored.push({ question_id: row.id, score: Number(score.toFixed(4)), stem: row.stem });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, config.ai.preselectLimit);
}

function writeDecision(db, decision) {
  const id = newId('dd');
  run(
    db,
    `INSERT INTO dedupe_decisions
       (id, trigger, subject_id, question_id, exact_hit, candidates,
        cloud_used, cloud_ok, cloud_raw, conclusion, note, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    decision.trigger,
    decision.subjectId,
    decision.questionId ?? null,
    decision.exactHit ? 1 : 0,
    JSON.stringify(decision.candidates ?? []),
    decision.cloudUsed ? 1 : 0,
    decision.cloudOk == null ? null : decision.cloudOk ? 1 : 0,
    decision.cloudRaw ?? null,
    decision.conclusion,
    decision.note ?? null,
    nowIso(),
  );
  return id;
}

/**
 * 判重主流程（v2 §6）。
 * @returns {Promise<{questionId:string, created:boolean, conclusion:string, decisionId:string, candidates:object[]}>}
 */
export async function resolveQuestion(db, { subjectId, stem, questionType, trigger, skipPreselect = false, source = null }) {
  const norm = normalizeStem(stem);

  // 1. 严格归一化原文判重
  const exact = findExact(db, subjectId, norm);
  if (exact) {
    if (exact.status === 'invalid') {
      run(
        db,
        "UPDATE questions SET status = 'needs_review', updated_at = ? WHERE id = ?",
        nowIso(),
        exact.id,
      );
      addQuestionFlags(db, exact.id, ['revived_from_invalid']);
      createReviewItem(db, {
        kind: 'question',
        targetType: 'question',
        targetId: exact.id,
        reason: '判重命中一道已失效题目，已恢复为需审查',
      });
    }
    const decisionId = writeDecision(db, {
      trigger,
      subjectId,
      questionId: exact.id,
      exactHit: true,
      conclusion: 'exact_reuse',
      note: '严格归一化原文命中',
    });
    return { questionId: exact.id, created: false, conclusion: 'exact_reuse', decisionId, candidates: [] };
  }

  // 2. 相似度预筛（科目未确认时跳过，直接新建并打标）
  const candidates = skipPreselect ? [] : preselect(db, { subjectId, stem, questionType });

  // 3. 无候选 → 新建
  if (!candidates.length) {
    const { question } = createQuestion(db, {
      subjectId,
      questionType,
      stem,
      source,
      status: skipPreselect ? 'needs_review' : 'normal',
      reviewFlags: skipPreselect ? ['subject_unconfirmed'] : [],
    });
    const decisionId = writeDecision(db, {
      trigger,
      subjectId,
      questionId: question.id,
      conclusion: 'no_candidate_created',
      note: skipPreselect ? '科目未确认，跳过预筛直接新建' : '无候选',
    });
    if (skipPreselect) {
      createReviewItem(db, {
        kind: 'subject',
        targetType: 'question',
        targetId: question.id,
        reason: '科目未确认，已跳过相似度预筛',
      });
    }
    return { questionId: question.id, created: true, conclusion: 'no_candidate_created', decisionId, candidates };
  }

  // 4. 有候选 → 云端判重
  const top = candidates[0];
  let cloudOk = false;
  let cloudRaw = null;
  try {
    const judged = await ai.judgeSameQuestion({ stem, candidateStem: top.stem });
    cloudRaw = JSON.stringify(judged);
    cloudOk = true;
    if (judged.same) {
      const decisionId = writeDecision(db, {
        trigger,
        subjectId,
        questionId: top.question_id,
        candidates,
        cloudUsed: true,
        cloudOk: true,
        cloudRaw,
        conclusion: 'similar_reuse',
      });
      return {
        questionId: top.question_id,
        created: false,
        conclusion: 'similar_reuse',
        decisionId,
        candidates,
      };
    }
    const { question } = createQuestion(db, { subjectId, questionType, stem, source });
    const decisionId = writeDecision(db, {
      trigger,
      subjectId,
      questionId: question.id,
      candidates,
      cloudUsed: true,
      cloudOk: true,
      cloudRaw,
      conclusion: 'created',
    });
    return { questionId: question.id, created: true, conclusion: 'created', decisionId, candidates };
  } catch (err) {
    cloudOk = false;
    cloudRaw = String(err?.message ?? err);
  }

  // 5. 云端失败 → 本地兜底（严格归一化回查）
  const fallback = findExact(db, subjectId, norm);
  if (fallback) {
    const decisionId = writeDecision(db, {
      trigger,
      subjectId,
      questionId: fallback.id,
      candidates,
      cloudUsed: true,
      cloudOk: false,
      cloudRaw,
      conclusion: 'fallback_reuse',
      note: '云端判重失败、本地兜底命中',
    });
    return { questionId: fallback.id, created: false, conclusion: 'fallback_reuse', decisionId, candidates };
  }

  const { question } = createQuestion(db, {
    subjectId,
    questionType,
    stem,
    source,
    status: 'needs_review',
    reviewFlags: ['dedupe_fallback'],
  });
  const decisionId = writeDecision(db, {
    trigger,
    subjectId,
    questionId: question.id,
    candidates,
    cloudUsed: true,
    cloudOk: false,
    cloudRaw,
    conclusion: 'fallback_created',
    note: '云端判重失败、本地兜底未命中，新建并打审查标记',
  });
  createReviewItem(db, {
    kind: 'dedupe_fallback',
    targetType: 'question',
    targetId: question.id,
    reason: '云端判重失败，本地兜底新建，可能是近似重复题',
  });
  return { questionId: question.id, created: true, conclusion: 'fallback_created', decisionId, candidates };
}

export function listDecisionsForQuestion(db, questionId) {
  return all(db, 'SELECT * FROM dedupe_decisions WHERE question_id = ? ORDER BY created_at', questionId);
}

export { stemPrefix };
