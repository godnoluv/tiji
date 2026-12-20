import { one, all, run } from '../db/index.js';
import { newId, nowIso } from '../domain/ids.js';
import { config } from '../config.js';

/**
 * 创建审查条目。同一 (kind, target) 已有 open 条目时不再新增行，
 * 而是把新原因合并进去（v2 §10.2）。否则同一条作答记录的"低置信度 / 字段不完整 /
 * 错因推测"会互相吞掉，只剩最早那条可见。
 */
export function createReviewItem(db, { kind, targetType, targetId, reason, confidence = null }) {
  const existing = one(
    db,
    `SELECT * FROM review_items
      WHERE kind = ? AND target_type = ? AND target_id = ? AND status = 'open'`,
    kind,
    targetType,
    targetId,
  );
  if (existing) {
    const reasons = String(existing.reason ?? '')
      .split('；')
      .filter(Boolean);
    if (reason && !reasons.includes(reason)) reasons.push(reason);
    const mergedReason = reasons.join('；');
    const mergedConfidence =
      existing.confidence == null
        ? confidence
        : confidence == null
          ? existing.confidence
          : Math.min(existing.confidence, confidence);
    if (mergedReason !== existing.reason || mergedConfidence !== existing.confidence) {
      run(
        db,
        'UPDATE review_items SET reason = ?, confidence = ? WHERE id = ?',
        mergedReason,
        mergedConfidence,
        existing.id,
      );
      return one(db, 'SELECT * FROM review_items WHERE id = ?', existing.id);
    }
    return existing;
  }

  const id = newId('rv');
  run(
    db,
    `INSERT INTO review_items
       (id, kind, target_type, target_id, reason, risk, confidence, status, created_at)
     VALUES (?,?,?,?,?,?,?, 'open', ?)`,
    id,
    kind,
    targetType,
    targetId,
    reason,
    config.review.risk[kind] ?? 40,
    confidence,
    nowIso(),
  );
  return one(db, 'SELECT * FROM review_items WHERE id = ?', id);
}

function targetSummary(db, item) {
  switch (item.target_type) {
    case 'answer_record': {
      const row = one(
        db,
        `SELECT a.id, a.status, a.cause, a.image_id, a.origin, q.id AS question_id, q.stem
           FROM answer_records a JOIN questions q ON q.id = a.question_id
          WHERE a.id = ?`,
        item.target_id,
      );
      return row ?? null;
    }
    case 'question': {
      const row = one(
        db,
        `SELECT id, stem, status, answer, explanation, source, subject_id
           FROM questions WHERE id = ?`,
        item.target_id,
      );
      return row ?? null;
    }
    case 'image': {
      return (
        one(
          db,
          `SELECT id, status, sha256, mime, last_question_id, review_flags
             FROM images WHERE id = ?`,
          item.target_id,
        ) ?? null
      );
    }
    case 'processing_attempt': {
      return (
        one(
          db,
          `SELECT pa.id, pa.image_id, pa.attempt_no, pa.status, pa.error, pa.raw_output,
                  pa.started_at, pa.finished_at
             FROM processing_attempts pa WHERE pa.id = ?`,
          item.target_id,
        ) ?? null
      );
    }
    default:
      return null;
  }
}

export function listReviewItems(db, { status = 'open', kind = null } = {}) {
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  const sql = `SELECT * FROM review_items
                ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                ORDER BY risk DESC, COALESCE(confidence, 1) ASC, created_at DESC`;
  return all(db, sql, ...params).map((item) => ({ ...item, target: targetSummary(db, item) }));
}

export function resolveReviewItem(db, reviewId, { status = 'resolved' } = {}) {
  const item = one(db, 'SELECT * FROM review_items WHERE id = ?', reviewId);
  if (!item) return null;
  run(
    db,
    'UPDATE review_items SET status = ?, resolved_at = ? WHERE id = ?',
    status,
    nowIso(),
    reviewId,
  );
  return one(db, 'SELECT * FROM review_items WHERE id = ?', reviewId);
}

/** 把某个目标下所有 open 条目结掉（审查动作完成后调用）；可按 kind 只结某一类 */
export function resolveItemsForTarget(db, targetType, targetId, { kind = null } = {}) {
  const params = [nowIso(), targetType, targetId];
  let sql = `UPDATE review_items SET status = 'resolved', resolved_at = ?
      WHERE target_type = ? AND target_id = ? AND status = 'open'`;
  if (kind) {
    sql += ' AND kind = ?';
    params.push(kind);
  }
  run(db, sql, ...params);
}
