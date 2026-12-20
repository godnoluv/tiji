/**
 * 题干拆分（纯函数，不碰 DOM，方便直接测）。
 *
 * 库里按约定是「题干一行、每个选项一行」，但早期数据和模型偶尔的发挥会把
 * A/B/C/D 挤在题干同一行里，这里统一处理：
 *   - 在 " A." " B)" 这类标记前断开（前面必须有空白或标点，避免拆到英文单词里的字母）
 *   - 第一个选项标记之前算题干，之后每行算一个选项，续行并回上一个选项
 */
const OPTION_START = /^[A-DＡ-Ｄ][.、．]/;
const OPTION_MARK = /(^|[\s，。；：、）)])([A-DＡ-Ｄ])\s*[.、．)）]\s*/g;

export function stemParts(raw) {
  const text = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!text) return { stem: '', options: [] };

  const marked = text.replace(OPTION_MARK, (_m, pre, letter) => `${pre}\n${letter}. `);
  const lines = marked
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  const firstOption = lines.findIndex((l) => OPTION_START.test(l));
  if (firstOption <= 0) return { stem: lines.join('\n'), options: [] };

  const options = [];
  for (const line of lines.slice(firstOption)) {
    if (OPTION_START.test(line)) options.push(line.replace(/^([A-DＡ-Ｄ])[.、．]\s*/, '$1. '));
    else if (options.length) options[options.length - 1] += ` ${line}`; // 长选项折行
  }
  return { stem: lines.slice(0, firstOption).join('\n'), options };
}

/** 列表里只要一行：题干首行 + （有选项时）选项数量提示 */
export function stemLine(raw) {
  const { stem, options } = stemParts(raw);
  const first = (stem || '').split('\n')[0] || '';
  return options.length ? `${first}（${options.length} 个选项）` : first;
}
