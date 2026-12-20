import { one, all, run } from '../db/index.js';
import { nowIso } from '../domain/ids.js';

/** 科目：用户指定优先，未指定时由 AI 给出；两者都没有则落"未分类" */
export function ensureSubject(db, name) {
  const n = String(name ?? '').trim() || '未分类';
  const found = one(db, 'SELECT * FROM subjects WHERE name = ?', n);
  if (found) return found;
  run(db, 'INSERT INTO subjects (name, created_at) VALUES (?, ?)', n, nowIso());
  return one(db, 'SELECT * FROM subjects WHERE name = ?', n);
}

/** 知识点预置 + 可增长 */
export function ensureKnowledge(db, subjectId, name) {
  const n = String(name ?? '').trim();
  if (!n) return null;
  const found = one(db, 'SELECT * FROM knowledge_points WHERE subject_id = ? AND name = ?', subjectId, n);
  if (found) return found;
  run(
    db,
    'INSERT INTO knowledge_points (subject_id, name, created_at) VALUES (?, ?, ?)',
    subjectId,
    n,
    nowIso(),
  );
  return one(db, 'SELECT * FROM knowledge_points WHERE subject_id = ? AND name = ?', subjectId, n);
}

export function listSubjects(db) {
  return all(
    db,
    `SELECT s.*, (SELECT COUNT(*) FROM questions q WHERE q.subject_id = s.id AND q.status != 'invalid') AS question_count
       FROM subjects s ORDER BY s.id`,
  );
}

/** 知识点列表；带 `question_count`（有效题数），供题库筛选与练题页展示 */
export function listKnowledgePoints(db, subjectId) {
  const sql = `SELECT k.*, s.name AS subject_name,
      (SELECT COUNT(*) FROM question_knowledge qk JOIN questions q ON q.id = qk.question_id
        WHERE qk.knowledge_id = k.id AND q.status != 'invalid') AS question_count
    FROM knowledge_points k JOIN subjects s ON s.id = k.subject_id
    ${subjectId ? 'WHERE k.subject_id = ?' : ''}
    ORDER BY k.subject_id, k.id`;
  return subjectId ? all(db, sql, Number(subjectId)) : all(db, sql);
}
