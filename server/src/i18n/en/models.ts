import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

/** 模型服务读不出来时的提示（设置 → 模型服务页的警示条直接显示这段）。 */
export const modelsEn: Record<string, TranslationEntry> = {
  "模型服务读取失败：{reason}": "Could not load model services: {reason}",
  "模型服务读取失败：读写引擎数据文件出错（{reason}）": "Could not load model services: reading or writing the engine data files failed ({reason})",
  "模型服务读取失败：登录凭据文件（auth.json）读不出来（{reason}）": "Could not load model services: the credential file (auth.json) could not be read ({reason})",
  "模型服务读取失败（服务商「{name}」）：{reason}": "Could not load model services (provider “{name}”): {reason}",
  "启动模型引擎": "Starting the model engine",
  "读取模型列表": "Reading the model list",
  "读取服务商列表": "Reading the provider list",
  "模型服务读取失败：{step}超过 {seconds} 秒没有响应": "Could not load model services: {step} did not respond within {seconds}s",
  "未知错误": "Unknown error",
};
