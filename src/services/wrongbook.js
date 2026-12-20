import { one, all } from '../db/index.js';

/**
 * 错题列表（v2 §8）。筛的是作答记录，不是题目。
 */
export function listWrongAnswers(db, filters = {}) {
  const { subjectId, knowledgeId, cause, from, to, limit = 100, offset = 0 } = filters;

  const where = ["a.status = 'wrong'", "q.status != 'invalid'"];
  const params = [];

  if (subjectId) {
    where.push('q.subject_id = ?');
    params.push(Number(subjectId));
  }
  if (knowledgeId) {
    where.push(
      'EXISTS (SELECT 1 FROM question_knowledge qk WHERE qk.question_id = q.id AND qk.knowledge_id = ?)',
    );
    params.push(Number(knowledgeId));
  }
  if (cause) {
    where.push('a.cause LIKE ?');
    params.push(`%${cause}%`);
  }
  if (from) {
    where.push('a.answered_at >= ?');
    params.push(from);
  }
  if (to) {
    where.push('a.answered_at <= ?');
    params.push(to);
  }

  const clauses = where.join(' AND ');
  const rows = all(
    db,
    `SELECT a.id, a.status, a.student_answer, a.cause, a.cause_origin, a.review_flags, a.origin,
            a.answered_at, a.image_id, a.question_id,
            q.stem, q.answer, q.explanation, q.subject_id, q.status AS question_status,
            s.name AS subject_name
       FROM answer_records a
       JOIN questions q ON q.id = a.question_id
       LEFT JOIN subjects s ON s.id = q.subject_id
      WHERE ${clauses}
      ORDER BY a.answered_at DESC
      LIMIT ? OFFSET ?`,
    ...params,
    Number(limit),
    Number(offset),
  );

  const total = one(
    db,
    `SELECT COUNT(*) AS n
       FROM answer_records a JOIN questions q ON q.id = a.question_id
      WHERE ${clauses}`,
    ...params,
  );

  return { items: rows, total: total?.n ?? rows.length };
}

/** 错题详情：题目 + 本次作答 + 本次作答对应的原图（v2 §8.3） */
export function getWrongAnswerDetail(db, answerId) {
  const record = one(
    db,
    `SELECT a.*, q.stem, q.answer, q.explanation, q.source, q.question_type,
            q.status AS question_status, s.name AS subject_name
       FROM answer_records a
       JOIN questions q ON q.id = a.question_id
       LEFT JOIN subjects s ON s.id = q.subject_id
      WHERE a.id = ?`,
    answerId,
  );
  if (!record) return null;

  const knowledge = all(
    db,
    `SELECT kp.id, kp.name, qk.role
       FROM question_knowledge qk JOIN knowledge_points kp ON kp.id = qk.knowledge_id
      WHERE qk.question_id = ?`,
    record.question_id,
  );

  const image = record.image_id
    ? one(db, 'SELECT id, sha256, mime, file_path, status FROM images WHERE id = ?', record.image_id)
    : null;

  return {
    answer: record,
    question: {
      id: record.question_id,
      stem: record.stem,
      answer: record.answer,
      explanation: record.explanation,
      source: record.source,
      question_type: record.question_type,
      status: record.question_status,
      subject_name: record.subject_name,
    },
    knowledge,
    image,
  };
}
