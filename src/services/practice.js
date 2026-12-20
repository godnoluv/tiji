import { one, all } from '../db/index.js';
import { config } from '../config.js';
import { addAnswerRecord } from './questions.js';
import { createReviewItem } from './review.js';
import * as structure from './structure.js';

export class PracticeError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'PracticeError';
    this.statusCode = statusCode;
  }
}

/**
 * 按知识点抽题（v2 §9）。
 * - 主/次知识点都算
 * - 默认包含已做过的题
 * - 3–5 道：不足全返；超过 5 道取作答次数少的，同次数随机
 */
export function pickPracticeQuestions(db, { knowledgeId = null, knowledgeIds = [], excludeDone = false, count = null }) {
  const ids = [...new Set([...(Array.isArray(knowledgeIds) ? knowledgeIds : []), knowledgeId].map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new PracticeError('必须选择至少一个知识点');
  const slots = ids.map(() => '?').join(',');

  const rows = all(
    db,
    `SELECT q.*,
            (SELECT COUNT(*) FROM answer_records a WHERE a.question_id = q.id) AS answer_count
       FROM questions q
      WHERE q.status != 'invalid'
        AND EXISTS (SELECT 1 FROM question_knowledge qk WHERE qk.question_id = q.id AND qk.knowledge_id IN (${slots}))`,
    ...ids,
  );

  const pool = rows.filter((r) => !(excludeDone && r.answer_count > 0));

  const buckets = new Map();
  for (const row of pool) {
    const list = buckets.get(row.answer_count) ?? [];
    list.push(row);
    buckets.set(row.answer_count, list);
  }

  const ordered = [];
  for (const count of [...buckets.keys()].sort((a, b) => a - b)) {
    const list = buckets.get(count).slice();
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    ordered.push(...list);
  }

  // 练题默认 3–5 道；导出试卷时允许调用方指定数量
  const limit = count == null ? config.practice.max : Math.min(50, Math.max(1, Number(count) || config.practice.max));
  const picked = ordered.slice(0, limit);

  return {
    picked: picked.map((q) => ({
      id: q.id,
      subject_id: q.subject_id,
      question_type: q.question_type,
      stem: q.stem,
      answer: q.answer,
      explanation: q.explanation,
      source: q.source,
      status: q.status,
      review_flags: q.review_flags,
      answer_count: q.answer_count,
      // 题目自带配图时，前端要能点开原图
      last_image_id:
        one(
          db,
          'SELECT image_id FROM answer_records WHERE question_id = ? AND image_id IS NOT NULL ORDER BY answered_at DESC LIMIT 1',
          q.id,
        )?.image_id ?? null,
    })),
    poolSize: pool.length,
    totalSize: rows.length,
    knowledgeIds: ids,
  };
}

export function getQuestionDetail(db, questionId) {
  const q = one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
  if (!q) return null;
  const subject = one(db, 'SELECT name FROM subjects WHERE id = ?', q.subject_id);
  return {
    ...q,
    subject_name: subject?.name ?? null,
    knowledge: all(
      db,
      `SELECT kp.id, kp.name, qk.role
         FROM question_knowledge qk JOIN knowledge_points kp ON kp.id = qk.knowledge_id
        WHERE qk.question_id = ?
        ORDER BY qk.role`,
      questionId,
    ),
    answers: all(
      db,
      'SELECT * FROM answer_records WHERE question_id = ? ORDER BY answered_at DESC',
      questionId,
    ),
  };
}

/**
 * 练题回填（v2 §9.5–9.8）。
 * 每次回填都新增一条作答记录，不修改历史。
 * 答案与解析直接展示题目已有内容，不调用 AI。
 */
export async function submitPracticeAnswer(db, { questionId, status }) {
  if (!['correct', 'wrong'].includes(status)) {
    throw new PracticeError('练题只接受 correct / wrong');
  }
  const question = one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
  if (!question) throw new PracticeError('题目不存在', 404);
  if (question.status === 'invalid') throw new PracticeError('题目已失效', 409);

  let cause = null;
  let causeOrigin = null;
  const flags = [];
  if (status === 'wrong') {
    cause = await structure.suggestCause(question.stem);
    causeOrigin = 'ai_guessed';
    flags.push('cause_guessed');
  }

  const record = addAnswerRecord(db, {
    questionId,
    status,
    cause,
    causeOrigin,
    reviewFlags: flags,
    origin: 'practice',
  });

  if (status === 'wrong') {
    createReviewItem(db, {
      kind: 'answer',
      targetType: 'answer_record',
      targetId: record.id,
      reason: '练题回填错误，错因由 AI 补生成，建议复核',
    });
  }

  return { answerRecord: record, question };
}
