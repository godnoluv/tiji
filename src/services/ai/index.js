import { config } from '../../config.js';
import * as mock from './mock.js';
import * as openai from './openai.js';

/**
 * Provider 注册表。新增真实模型：实现同样的四个函数后在此注册。
 * 接口约定见 ./mock.js 顶部注释。
 *
 * 当前可用：mock（默认，零外网）、openai（任意 OpenAI 兼容 /chat/completions 服务）。
 * 切换：AI_PROVIDER=openai + AI_BASE_URL / AI_MODEL / AI_API_KEY，见 README。
 */
const registry = {
  mock,
  openai,
};

export function provider() {
  return registry[config.ai.provider] ?? mock;
}

export function recognize(input) {
  return provider().recognize(input);
}

export function judgeSameQuestion(payload) {
  return provider().judgeSameQuestion(payload);
}

export function generateCause(payload) {
  return provider().generateCause(payload);
}

export function assessQuestions(payload) {
  return provider().assessQuestions(payload);
}

export function explainQuestion(payload) {
  return provider().explainQuestion(payload);
}
