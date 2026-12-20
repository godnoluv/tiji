/**
 * 严格归一化：用于"原文判重"。
 * 目标是"两条题干只有排版差异时必须相等"，宁可少合并不可错合并。
 */
export function normalizeStem(input) {
  if (input == null) return '';
  let s = String(input).normalize('NFKC');
  s = s.toLowerCase();
  // 去掉分值标注，如（5分）
  s = s.replace(/[（(][^（()）]{0,12}分[）)]/g, '');
  // 去掉所有空白（含全角空格）
  s = s.replace(/[\s\u3000]+/g, '');
  // 去掉标点与装饰符
  s = s.replace(/[，。、；：？！“”‘’（）【】《》〈〉·…—～,.;:?!"'`()\[\]{}<>~\-—_+\*/\\|@#$%^&=]/g, '');
  return s;
}

/** 预筛粗筛用的前缀（不是判重依据，只用于缩小扫描范围） */
export function stemPrefix(normalized, len = 24) {
  return normalized.slice(0, len);
}
