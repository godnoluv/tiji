import { one, all } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import {
  addAnswerRecord,
  getQuestionKnowledge,
  setKnowledge,
  updateAnswerRecord,
  updateQuestion,
  createQuestion,
} from './questions.js';
import { resolveItemsForTarget } from './review.js';
import { createReviewItem } from './review.js';

/** 把作答记录改挂到另一道题（v2 §10.5） */
export function retargetAnswer(db, answerId, targetQuestionId) {
  const target = one(db, 'SELECT * FROM questions WHERE id = ?', targetQuestionId);
  if (!target) {
    const err = new Error('目标题目不存在');
    err.statusCode = 404;
    throw err;
  }
  const updated = updateAnswerRecord(db, answerId, { question_id: targetQuestionId });
  resolveItemsForTarget(db, 'answer_record', answerId);
  return updated;
}

/** 批量把多条作答记录改挂到同一道题（v2 §10.5 的批量版） */
export function retargetMany(db, reviewIds, targetQuestionId) {
  const ids = (Array.isArray(reviewIds) ? reviewIds : []).filter(Boolean);
  if (!ids.length) {
    const err = new Error('没有选中要改挂的审查项');
    err.statusCode = 400;
    throw err;
  }
  const target = one(db, 'SELECT id FROM questions WHERE id = ?', targetQuestionId);
  if (!target) {
    const err = new Error('目标题目不存在');
    err.statusCode = 404;
    throw err;
  }
  const moved = [];
  const skipped = [];
  for (const reviewId of ids) {
    const item = one(db, 'SELECT * FROM review_items WHERE id = ?', reviewId);
    if (!item || item.kind !== 'answer' || item.target_type !== 'answer_record') {
      skipped.push({ id: reviewId, reason: '不是作答类审查项' });
      continue;
    }
    const record = one(db, 'SELECT id FROM answer_records WHERE id = ?', item.target_id);
    if (!record) {
      skipped.push({ id: reviewId, reason: '对应作答记录不存在' });
      continue;
    }
    updateAnswerRecord(db, item.target_id, { question_id: targetQuestionId });
    resolveItemsForTarget(db, 'answer_record', item.target_id);
    moved.push(item.target_id);
  }
  return { questionId: targetQuestionId, moved, skipped };
}

/** 从审查项直接新建题目，并把作答记录挂过去（v2 §10.5） */
export function createQuestionFromReview(db, { answerId, subjectId, questionType, stem, answer, explanation, source }) {
  if (!subjectId) {
    const err = new Error('缺少科目');
    err.statusCode = 400;
    throw err;
  }
  const { question, created } = createQuestion(db, {
    subjectId: Number(subjectId),
    questionType: questionType ?? 'other',
    stem,
    answer,
    explanation,
    source,
  });
  if (answerId) retargetAnswer(db, answerId, question.id);
  return { question, created };
}

export { addAnswerRecord, getQuestionKnowledge, setKnowledge, updateQuestion, createReviewItem, nowIso };
