/** 图片自动命名：用科目 + 前两个知识点 + 题数，替代哈希编号，让人一眼知道照片是什么。 */

import { all, run } from '../db/index.js';

function clip(value, max = 22) {
  const chars = [...String(value ?? '')];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

export function buildImageTitle(db, questionIds = [], fallbackSubject = '题目') {
  const ids = [...new Set(questionIds.filter(Boolean))];
  let subject = '';
  const topics = [];
  for (const questionId of ids) {
    if (topics.length >= 2) break;
    if (!subject) {
      subject = all(
        db,
        'SELECT s.name FROM questions q JOIN subjects s ON s.id = q.subject_id WHERE q.id = ?',
        questionId,
      )[0]?.name ?? '';
    }
    const points = all(
      db,
      `SELECT kp.name, qk.role FROM question_knowledge qk
         JOIN knowledge_points kp ON kp.id = qk.knowledge_id
        WHERE qk.question_id = ? ORDER BY CASE qk.role WHEN 'primary' THEN 0 ELSE 1 END, qk.rowid`,
      questionId,
    );
    for (const point of points) {
      const name = String(point.name ?? '').trim();
      if (name && !topics.includes(name)) topics.push(name);
      if (topics.length >= 2) break;
    }
  }
  const subjectText = clip(subject || fallbackSubject || '题目', 10);
  const count = ids.length;
  const topicText = topics.map((x) => clip(x, 13)).join('、');
  if (!topicText) return `${subjectText} · ${count > 1 ? `${count} 道题` : '练习照片'}`;
  return `${subjectText} · ${topicText}${count > 1 ? `等 ${count} 题` : ''}`;
}

/** 为旧图片补标题；只读已有题目/知识点，不调用模型。返回更新张数。 */
export function backfillImageTitles(db) {
  const rows = all(db, "SELECT id FROM images WHERE status = 'done' AND (title IS NULL OR TRIM(title) = '')");
  let updated = 0;
  for (const image of rows) {
    const ids = all(
      db,
      `SELECT a.question_id FROM answer_records a
        WHERE a.image_id = ? AND a.question_id IS NOT NULL
        GROUP BY a.question_id ORDER BY MIN(a.rowid)`,
      image.id,
    ).map((x) => x.question_id);
    if (!ids.length) continue;
    const title = buildImageTitle(db, ids);
    run(db, 'UPDATE images SET title = ? WHERE id = ?', title, image.id);
    updated += 1;
  }
  return updated;
}
