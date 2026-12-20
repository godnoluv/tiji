import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 打开（并初始化）数据库。schema 全部 IF NOT EXISTS，可重复执行。
 */
export function openDb({ dbFile, schemaFile }) {
  mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(readFileSync(schemaFile, 'utf8'));
  migrate(db);
  return db;
}

/**
 * 轻量迁移：CREATE TABLE IF NOT EXISTS 不会给已有的表补列。
 * 老库升级时在这里按需 ALTER TABLE ADD COLUMN（只加列，不改不删）。
 */
function migrate(db) {
  const columns = [
    ['answer_records', 'student_answer', 'TEXT'],
    ['images', 'title', 'TEXT'],
  ];
  for (const [table, column, type] of columns) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!existing.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  // 旧版本保存了本机绝对路径；同步到另一种操作系统会失效。统一迁移为 data/ 下的相对路径。
  const portable = (value, folder) => folder + '/' + String(value).replaceAll('\\', '/').split('/').pop();
  db.exec('BEGIN');
  try {
    const updateImage = db.prepare('UPDATE images SET file_path = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, file_path FROM images').all()) {
      const normalized = portable(row.file_path, 'images');
      if (normalized !== row.file_path) updateImage.run(normalized, row.id);
    }
    const updateTriage = db.prepare('UPDATE study_triage_runs SET annotated_path = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, annotated_path FROM study_triage_runs WHERE annotated_path IS NOT NULL').all()) {
      const normalized = portable(row.annotated_path, 'triage');
      if (normalized !== row.annotated_path) updateTriage.run(normalized, row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export function one(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}

/** 仅用于同步代码块的事务；不要传 async 函数进来 */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}
