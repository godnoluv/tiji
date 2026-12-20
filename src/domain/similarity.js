/**
 * 字符二元组 Dice 系数。骨架期的相似度实现。
 * 明确不是向量语义判重（v2 §11.2 排除），只做"字面很像"的候选召回。
 */
export function bigrams(s) {
  const map = new Map();
  if (!s) return map;
  if (s.length === 1) {
    map.set(s, 1);
    return map;
  }
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    map.set(g, (map.get(g) ?? 0) + 1);
  }
  return map;
}

export function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  // 长度差超过一半，直接判 0，避免长题全量比对
  if (Math.abs(la - lb) / Math.max(la, lb) > 0.5) return 0;

  const ga = bigrams(a);
  const gb = bigrams(b);
  let overlap = 0;
  for (const [g, ca] of ga) {
    const cb = gb.get(g);
    if (cb) overlap += Math.min(ca, cb);
  }
  const total = la - 1 + (lb - 1);
  if (total <= 0) return a === b ? 1 : 0;
  return (2 * overlap) / total;
}
