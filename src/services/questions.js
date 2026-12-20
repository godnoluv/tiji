import { one, all, run, tx } from '../db/index.js';
import { newId, nowIso, mergeFlags, parseFlags } from '../domain/ids.js';
import { normalizeStem, stemPrefix } from '../domain/normalize.js';
import { ensureKnowledge } from './subjects.js';

/**
 * 新建题目。并发兜底：唯一约束冲突时回查并当作复用。
 * @returns {{question: object, created: boolean}}
 */
export function createQuestion(db, input) {
  const {
    subjectId,
    questionType = 'other',
    stem,
    answer = null,
    explanation = null,
    source = null,
    status = 'normal',
    reviewFlags = [],
  } = input;

  const norm = normalizeStem(stem);
  const id = newId('q');
  const ts = nowIso();

  try {
    run(
      db,
      `INSERT INTO questions
         (id, subject_id, question_type, stem, stem_normalized, stem_prefix,
          answer, explanation, source, status, review_flags, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      subjectId,
      questionType,
      String(stem).trim(),
      norm,
      stemPrefix(norm),
      answer,
      explanation,
      source,
      status,
      JSON.stringify(reviewFlags),
      ts,
      ts,
    );
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message))) {
      const existing = one(
        db,
        'SELECT * FROM questions WHERE subject_id = ? AND stem_normalized = ?',
        subjectId,
        norm,
      );
      if (existing) return { question: existing, created: false };
    }
    throw err;
  }

  return { question: one(db, 'SELECT * FROM questions WHERE id = ?', id), created: true };
}

const EDITABLE = new Set([
  'question_type',
  'stem',
  'answer',
  'explanation',
  'source',
  'status',
]);

/** 编辑题目。改题干时同步刷新归一化字段，冲突（撞上已存在的同题）直接报错。 */
export function updateQuestion(db, questionId, patch) {
  const current = one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
  if (!current) return null;

  const sets = [];
  const params = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!EDITABLE.has(k)) continue;
    sets.push(`${k} = ?`);
    params.push(v);
  }
  if (typeof patch.stem === 'string' && patch.stem.trim()) {
    const norm = normalizeStem(patch.stem);
    sets.push('stem_normalized = ?', 'stem_prefix = ?');
    params.push(norm, stemPrefix(norm));
  }
  if (Array.isArray(patch.review_flags)) {
    sets.push('review_flags = ?');
    params.push(JSON.stringify(patch.review_flags));
  }
  if (!sets.length) return current;

  sets.push('updated_at = ?');
  params.push(nowIso(), questionId);

  try {
    run(db, `UPDATE questions SET ${sets.join(', ')} WHERE id = ?`, ...params);
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message))) {
      const e = new Error('该科目下已存在归一化题干完全相同的题目');
      e.statusCode = 409;
      throw e;
    }
    throw err;
  }
  return one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
}

export function addQuestionFlags(db, questionId, flags) {
  const q = one(db, 'SELECT review_flags FROM questions WHERE id = ?', questionId);
  if (!q) return;
  run(
    db,
    'UPDATE questions SET review_flags = ?, updated_at = ? WHERE id = ?',
    mergeFlags(q.review_flags, flags),
    nowIso(),
    questionId,
  );
}

/** 摘掉某个标记（例如人工确认科目后清除 subject_unconfirmed） */
export function removeQuestionFlag(db, questionId, flag) {
  const q = one(db, 'SELECT review_flags FROM questions WHERE id = ?', questionId);
  if (!q) return;
  const flags = parseFlags(q.review_flags).filter((f) => f !== flag);
  run(
    db,
    'UPDATE questions SET review_flags = ?, updated_at = ? WHERE id = ?',
    JSON.stringify(flags),
    nowIso(),
    questionId,
  );
}

/**
 * 改科目（v2 §10.4、附录 B：审查视图可改科目）。
 * 知识点按科目归属，旧关联在改科目后不再成立 → 默认清空；可在同一次调用里给出新的知识点。
 * 撞上"该科目下已有归一化题干相同的题目"时抛 409。
 */
export function changeQuestionSubject(db, questionId, subjectId, { knowledgePoints = null } = {}) {
  const current = one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
  if (!current) return null;

  const subject = one(db, 'SELECT * FROM subjects WHERE id = ?', Number(subjectId));
  if (!subject) {
    const err = new Error('科目不存在');
    err.statusCode = 404;
    throw err;
  }
  if (subject.id === current.subject_id) return current;

  try {
    run(
      db,
      'UPDATE questions SET subject_id = ?, updated_at = ? WHERE id = ?',
      subject.id,
      nowIso(),
      questionId,
    );
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message))) {
      const e = new Error('该科目下已存在归一化题干完全相同的题目');
      e.statusCode = 409;
      throw e;
    }
    throw err;
  }

  run(db, 'DELETE FROM question_knowledge WHERE question_id = ?', questionId);
  if (Array.isArray(knowledgePoints) && knowledgePoints.length) {
    setKnowledge(db, questionId, subject.id, knowledgePoints);
  }
  const links = one(
    db,
    'SELECT COUNT(*) AS n FROM question_knowledge WHERE question_id = ?',
    questionId,
  );
  if (!links?.n) addQuestionFlags(db, questionId, ['missing_primary_knowledge']);

  return one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
}

/**
 * 关联知识点。主知识点唯一，缺失时留空（调用方打标记）。
 * @param {{name?:string, knowledge_id?:number, role:'primary'|'secondary'}[]} items
 */
export function setKnowledge(db, questionId, subjectId, items) {
  run(db, 'DELETE FROM question_knowledge WHERE question_id = ?', questionId);
  for (const item of items ?? []) {
    const kp = item.knowledge_id
      ? one(db, 'SELECT * FROM knowledge_points WHERE id = ?', item.knowledge_id)
      : ensureKnowledge(db, subjectId, item.name);
    if (!kp) continue;
    try {
      run(
        db,
        'INSERT INTO question_knowledge (question_id, knowledge_id, role) VALUES (?,?,?)',
        questionId,
        kp.id,
        item.role === 'primary' ? 'primary' : 'secondary',
      );
    } catch {
      /* 重复关联忽略 */
    }
  }
}

export function getQuestionKnowledge(db, questionId) {
  return all(
    db,
    `SELECT kp.id, kp.name, qk.role
       FROM question_knowledge qk
       JOIN knowledge_points kp ON kp.id = qk.knowledge_id
      WHERE qk.question_id = ?
      ORDER BY qk.role`,
    questionId,
  );
}

export function addAnswerRecord(db, input) {
  const {
    questionId,
    status,
    imageId = null,
    imageUploadId = null,
    studentAnswer = null,
    cause = null,
    causeOrigin = null,
    reviewFlags = [],
    origin = 'image',
  } = input;

  const id = newId('a');
  const ts = nowIso();
  run(
    db,
    `INSERT INTO answer_records
       (id, question_id, image_id, image_upload_id, status, student_answer, cause, cause_origin,
        review_flags, origin, answered_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    questionId,
    imageId,
    imageUploadId,
    status,
    studentAnswer ?? null,
    status === 'wrong' ? cause : null,
    status === 'wrong' ? causeOrigin : null,
    JSON.stringify(reviewFlags),
    origin,
    ts,
    ts,
  );
  return one(db, 'SELECT * FROM answer_records WHERE id = ?', id);
}

export function updateAnswerRecord(db, answerId, patch) {
  const sets = [];
  const params = [];
  for (const k of ['cause', 'cause_origin', 'question_id', 'review_flags']) {
    if (!(k in patch)) continue;
    sets.push(`${k} = ?`);
    params.push(k === 'review_flags' ? JSON.stringify(patch[k] ?? []) : patch[k]);
  }
  if (!sets.length) return null;
  params.push(answerId);
  run(db, `UPDATE answer_records SET ${sets.join(', ')} WHERE id = ?`, ...params);
  return one(db, 'SELECT * FROM answer_records WHERE id = ?', answerId);
}

/**
 * 彻底删除一道题（硬删除）。
 *
 * 说明：题目下面挂着作答记录、判重留痕、知识点关联、图片的 last_question_id，
 * 外键没有 ON DELETE 级联，所以这里按依赖顺序手动清理：
 *   - images.last_question_id 置空（图片本身保留）
 *   - dedupe_decisions.question_id 置空（留痕保留，仍能看到"这题当初怎么判的"）
 *   - 该题与其作答记录上的审查项一并删掉（目标没了，留着就是脏数据）
 *   - 删作答记录、知识点关联，最后删题目
 *
 * @param {boolean} options.withAnswers 有作答记录时是否一起删；false 且存在作答 → throw DELETE_NEEDS_CONFIRM
 */
export function deleteQuestion(db, questionId, { withAnswers = false } = {}) {
  const question = one(db, 'SELECT * FROM questions WHERE id = ?', questionId);
  if (!question) {
    const err = new Error('题目不存在');
    err.statusCode = 404;
    throw err;
  }
  const answers = all(db, 'SELECT id FROM answer_records WHERE question_id = ?', questionId);
  if (answers.length && !withAnswers) {
    const err = new Error(`这道题有 ${answers.length} 条作答记录，删除会一并删掉；确认后再删`);
    err.statusCode = 409;
    err.answerCount = answers.length;
    throw err;
  }

  const counts = { answers: answers.length, knowledge: 0, reviewItems: 0, dedupeDecisions: 0, triageRuns: 0 };
  tx(db, () => {
    run(db, 'UPDATE images SET last_question_id = NULL WHERE last_question_id = ?', questionId);
    counts.dedupeDecisions = run(
      db,
      'UPDATE dedupe_decisions SET question_id = NULL WHERE question_id = ?',
      questionId,
    ).changes;
    const answerIds = answers.map((a) => a.id);
    // 学情判断引用作答记录和题目；删题前清掉对应结论与不再有结论的轮次，避免留下悬空引用。
    const answerSlots = answerIds.length ? answerIds.map(() => '?').join(',') : null;
    const judgementWhere = answerSlots
      ? `question_id = ? OR answer_record_id IN (${answerSlots})`
      : 'question_id = ?';
    const judgementParams = answerSlots ? [questionId, ...answerIds] : [questionId];
    const triageRunIds = all(
      db,
      `SELECT DISTINCT run_id AS id FROM study_judgements WHERE ${judgementWhere}`,
      ...judgementParams,
    );
    run(db, `DELETE FROM study_judgements WHERE ${judgementWhere}`, ...judgementParams);
    for (const triageRun of triageRunIds) {
      counts.triageRuns += run(
        db,
        `DELETE FROM study_triage_runs WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM study_judgements sj WHERE sj.run_id = study_triage_runs.id)`,
        triageRun.id,
      ).changes;
    }
    if (answerIds.length) {
      counts.reviewItems += run(
        db,
        `DELETE FROM review_items WHERE target_type = 'answer_record'
           AND target_id IN (${answerIds.map(() => '?').join(',')})`,
        ...answerIds,
      ).changes;
      run(db, 'DELETE FROM answer_records WHERE question_id = ?', questionId);
    }
    counts.reviewItems += run(
      db,
      "DELETE FROM review_items WHERE target_type = 'question' AND target_id = ?",
      questionId,
    ).changes;
    counts.knowledge = run(db, 'DELETE FROM question_knowledge WHERE question_id = ?', questionId).changes;
    run(db, 'DELETE FROM questions WHERE id = ?', questionId);
  });

  return { id: questionId, ...counts };
}

/**
 * 题库列表（浏览入口）：分页 + 科目 / 知识点 / 状态 / 关键词筛选（v2 §10 的浏览侧注脚）。
 * 关键词走归一化题干 LIKE，和判重口径一致：标点、空白、大小写不影响命中。
 */
export function listQuestions(db, options = {}) {
  const subjectId =
    options.subjectId != null && options.subjectId !== '' ? Number(options.subjectId) : null;
  const knowledgeId =
    options.knowledgeId != null && options.knowledgeId !== '' ? Number(options.knowledgeId) : null;
  const status = options.status ? String(options.status) : null;
  const keyword = options.q ? normalizeStem(String(options.q)) : '';
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
  const offset = Math.max(0, Number(options.offset) || 0);

  const where = [];
  const params = [];
  if (subjectId != null) {
    where.push('q.subject_id = ?');
    params.push(subjectId);
  }
  if (status) {
    where.push('q.status = ?');
    params.push(status);
  }
  if (keyword) {
    where.push('q.stem_normalized LIKE ?');
    params.push(`%${keyword}%`);
  }
  if (knowledgeId != null) {
    where.push(
      'EXISTS (SELECT 1 FROM question_knowledge qk WHERE qk.question_id = q.id AND qk.knowledge_id = ?)',
    );
    params.push(knowledgeId);
  }
  const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

  const total = one(db, `SELECT COUNT(*) AS n FROM questions q${whereSql}`, ...params).n;
  const items = all(
    db,
    `SELECT q.*, s.name AS subject_name,
            (SELECT COUNT(*) FROM answer_records a WHERE a.question_id = q.id) AS answer_count,
            (SELECT COUNT(*) FROM answer_records a WHERE a.question_id = q.id AND a.status = 'wrong')
              AS wrong_count
       FROM questions q JOIN subjects s ON s.id = q.subject_id
       ${whereSql}
      ORDER BY q.updated_at DESC, q.rowid DESC
      LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  ).map((row) => ({ ...row, knowledge: getQuestionKnowledge(db, row.id) }));

  return { items, total, limit, offset };
}
