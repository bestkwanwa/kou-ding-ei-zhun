import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createZhipu } from "zhipu-ai-provider";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { AppConfig, ProviderName } from "../config/index.js";

export type ModelFactory = (modelId: string) => LanguageModelV3;

const PROVIDER_FACTORIES: Record<ProviderName, (config: AppConfig) => ModelFactory> = {
  zhipu(config) {
    const provider = createZhipu({
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    });
    return (modelId) => provider(modelId);
  },
  openai(config) {
    const provider = createOpenAI({
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    });
    return (modelId) => provider(modelId);
  },
  anthropic(config) {
    const provider = createAnthropic({
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    });
    return (modelId) => provider(modelId);
  },
};

export function createModelFactory(config: AppConfig): ModelFactory {
  // 未知供应商已在 loadConfig 的 resolveProvider 处拦截，此处映射为全函数。
  // LLM 请求/响应观测由 trace 系统承担（.kda/traces/，见 trace/）—— provider 不再包 fetch。
  return PROVIDER_FACTORIES[config.provider](config);
}
