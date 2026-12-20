import { randomBytes } from 'node:crypto';

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

/** 把任意 JSON 字段安全解析成数组 */
export function parseFlags(raw) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** 合并去重的审查标记 */
export function mergeFlags(existing, incoming) {
  const set = new Set(parseFlags(existing));
  for (const f of incoming ?? []) set.add(f);
  return JSON.stringify([...set]);
}
