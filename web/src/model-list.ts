// 设置 → 模型「添加模型」和思考档的纯函数：按名字 / ref 过滤，按服务商分组，按模型的档收思考档；
// 以及「站名 · 模型名」这种标签（三个中转站有同名模型时，只看模型名分不出是哪一家）。界面直接用，测试单独跑。
import { t } from "../../shared/i18n.ts";
import type { ModelInfo, ProviderSettings, ThinkingLevel } from "../../shared/types.ts";

/** 思考档从低到高，和引擎的顺序一致（fitThinking 用）。 */
export const THINKING_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 这个模型能选的思考档（引擎给的）：不会推理的模型只有 off。 */
export function thinkingLevels(model: ModelInfo | undefined): ThinkingLevel[] {
  return model?.thinkingLevels ?? ["off"];
}

/** 换了模型后原来的档不在新模型的档里：往下取最近的一档；一档都没有才是 off。 */
export function fitThinking(model: ModelInfo | undefined, wants: ThinkingLevel): ThinkingLevel {
  const levels = thinkingLevels(model);
  if (!model || levels.includes(wants)) return wants;
  const rank = THINKING_ORDER.indexOf(wants);
  return [...levels].reverse().find((level) => THINKING_ORDER.indexOf(level) <= rank) ?? "off";
}

/** ref 拆成服务商和模型 id（"haha/deepseek-v4.1-flash" → { provider: "haha", id: "deepseek-v4.1-flash" }）。 */
export function splitRef(ref: string): { provider: string; id: string } {
  const slash = ref.indexOf("/");
  return slash < 0 ? { provider: "", id: ref } : { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

/** 服务商的显示名：设置里给的名字（中转站的名字），拿不到就用 id。 */
export function providerLabel(provider: string, providers: readonly ProviderSettings[] = []): string {
  if (!provider) return "";
  const found = providers.find((item) => item.id === provider);
  const name = found && found.kind === "custom" ? found.name?.trim() : "";
  return name || provider;
}

/** 模型名：可用模型里的显示名，拿不到就用 ref 的模型 id。 */
export function modelName(ref: string, models: readonly ModelInfo[] | null | undefined): string {
  return models?.find((model) => model.ref === ref)?.name ?? splitRef(ref).id;
}

/** 下拉、胶囊上显示的「站名 · 模型名」；没有服务商（ref 里没斜杠）就只显示模型名。
 * 模型不在可用模型里（还没加载、已删掉、旧数据里的 ref）就原样显示 ref，不硬拆成「站 · 模型」。 */
export function modelLabel(ref: string, models: readonly ModelInfo[] | null | undefined, providers: readonly ProviderSettings[] = []): string {
  if (!ref) return "";
  const found = models?.find((model) => model.ref === ref);
  if (!found) return ref;
  const { provider, id } = splitRef(ref);
  const name = found.name?.trim() || id;
  return provider ? `${providerLabel(provider, providers)} · ${name}` : name;
}

/** 组件里统一用这一份取标签，别各写一份。 */
export function modelLabeler(models: readonly ModelInfo[] | null | undefined, providers: readonly ProviderSettings[] = []) {
  return (ref: string) => modelLabel(ref, models, providers);
}

/** 某个站里和 ref 同一个模型的 ref：先按模型 id，再按模型名（中转站之间 id 常一样，名字偶尔才一样）。 */
export function matchStationModel(
  ref: string,
  candidates: readonly ModelInfo[],
  sourceModels?: readonly ModelInfo[] | null,
): { ref: string; how: "id" | "name" } | null {
  if (!ref) return null;
  const { id } = splitRef(ref);
  const byId = candidates.find((model) => model.id === id);
  if (byId) return { ref: byId.ref, how: "id" };
  const sourceName = modelName(ref, sourceModels).trim().toLowerCase();
  const byName = candidates.find((model) => model.name.trim().toLowerCase() === sourceName || model.id.trim().toLowerCase() === sourceName);
  return byName ? { ref: byName.ref, how: "name" } : null;
}

/** 按名字 / ref 过滤，不区分大小写；空串就是全部。 */
export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter((model) => model.name.toLowerCase().includes(q) || model.ref.toLowerCase().includes(q));
}

/** 按服务商分组，服务商按第一次出现的顺序，组内保持原顺序。 */
export function groupByProvider(models: ModelInfo[]): { provider: string; models: ModelInfo[] }[] {
  const groups: { provider: string; models: ModelInfo[] }[] = [];
  for (const model of models) {
    let group = groups.find((item) => item.provider === model.provider);
    if (!group) {
      group = { provider: model.provider, models: [] };
      groups.push(group);
    }
    group.models.push(model);
  }
  return groups;
}

/** 模型下拉的选项：可用模型；已经选了、后来又从可用模型里去掉的，照实列在最后，不显示成空。 */
export function rosterOptions(roster: { ref: string }[], current: string | undefined, name: (ref: string) => string) {
  const options = roster.map((entry) => ({ value: entry.ref, label: name(entry.ref) }));
  return current && !roster.some((entry) => entry.ref === current) ? [...options, { value: current, label: t("{name}（不在可用模型里）", { name: name(current) }) }] : options;
}
