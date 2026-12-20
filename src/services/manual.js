import { one } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import { config } from '../config.js';
import {
  addAnswerRecord,
  getQuestionKnowledge,
  setKnowledge,
  updateQuestion,
} from './questions.js';
import { createReviewItem } from './review.js';
import { ensureSubject } from './subjects.js';
import { resolveQuestion } from './dedupe.js';
import * as structure from './structure.js';

export const ANSWER_STATUSES = ['correct', 'wrong', 'unanswered'];

export class ManualError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ManualError';
    this.statusCode = statusCode;
  }
}

/** 只生成草稿，不落库（v2 §7.2） */
export async function draftFromStem(stem) {
  if (!stem || String(stem).trim().length < 2) throw new ManualError('题干过短');
  const recognized = await structure.recognizeStructured({ text: String(stem).trim() });
  return recognized.data;
}

/**
 * 提交手动录入：走与图片完全相同的判重/留痕/作答记录落库流程（v2 §7.3）。
 * 与图片路径一致：用户填写的出处优先；图片路径也可由 AI 从照片真实可见文字提取，但不会覆盖已有出处。
 */
export async function submitManual(db, input) {
  const {
    stem,
    source = null,
    declaredStatus,
    answer = null,
    explanation = null,
    subjectName = null,
    questionType = null,
    cause: inputCause = null,
    knowledgePoints = [],
  } = input;

  if (!stem || String(stem).trim().length < 2) throw new ManualError('题干不能为空');
  if (!ANSWER_STATUSES.includes(declaredStatus)) {
    throw new ManualError('必须选择作答状态（correct / wrong / unanswered）');
  }

  let subjectName2 = subjectName;
  let qType = questionType;
  let kps = Array.isArray(knowledgePoints) ? knowledgePoints : [];
  // 科目来源：用户指定优先；取 AI 输出时一律按"未确认"处理（v2 §1、§6.2）
  let subjectUnconfirmed = false;

  if (!subjectName2) {
    const draft = await draftFromStem(stem);
    subjectName2 = draft.subject;
    subjectUnconfirmed =
      !draft.subject || Number(draft.subjectConfidence ?? 1) < config.ai.subjectLowConfidence;
    qType = qType ?? draft.questionType;
    if (!kps.length) kps = draft.knowledgePoints ?? [];
  }
  if (!qType) qType = 'other';

  const subject = ensureSubject(db, subjectName2 || '未分类');

  const dedupe = await resolveQuestion(db, {
    subjectId: subject.id,
    stem,
    questionType: qType,
    trigger: 'manual',
    skipPreselect: subjectUnconfirmed,
  });

  // 新建题写入答案/解析/出处；复用题只补空字段，不覆盖已有内容
  const existing = one(db, 'SELECT * FROM questions WHERE id = ?', dedupe.questionId);
  if (dedupe.created) {
    const patch = {};
    if (answer != null) patch.answer = answer;
    if (explanation != null) patch.explanation = explanation;
    if (source) patch.source = source;
    if (Object.keys(patch).length) updateQuestion(db, dedupe.questionId, patch);
  } else {
    // 复用只补空字段，不覆盖已有内容；与图片路径保持一致（答案 + 解析 + 出处）
    if (!existing.answer && answer) updateQuestion(db, dedupe.questionId, { answer });
    if (!existing.explanation && explanation) {
      updateQuestion(db, dedupe.questionId, { explanation });
    }
    if (!existing.source && source) updateQuestion(db, dedupe.questionId, { source });
  }

  const points = (kps ?? []).map((p) =>
    typeof p === 'string' ? { name: p, role: 'secondary' } : p,
  );
  if (points.length) setKnowledge(db, dedupe.questionId, subject.id, points);

  // 错因：仅错误时补生成一次
  let cause = inputCause;
  let causeOrigin = cause ? 'manual' : null;
  const flags = [];
  if (declaredStatus === 'wrong' && !cause) {
    cause = await structure.suggestCause(stem);
    causeOrigin = 'ai_guessed';
    flags.push('cause_guessed');
  }

  const record = addAnswerRecord(db, {
    questionId: dedupe.questionId,
    status: declaredStatus,
    cause,
    causeOrigin,
    reviewFlags: flags,
    origin: 'manual',
  });

  if (flags.includes('cause_guessed')) {
    createReviewItem(db, {
      kind: 'answer',
      targetType: 'answer_record',
      targetId: record.id,
      reason: '错因由 AI 推测，建议复核',
    });
  }

  return {
    questionId: dedupe.questionId,
    answerRecordId: record.id,
    conclusion: dedupe.conclusion,
    decisionId: dedupe.decisionId,
    created: dedupe.created,
    knowledge: getQuestionKnowledge(db, dedupe.questionId),
    at: nowIso(),
  };
}
