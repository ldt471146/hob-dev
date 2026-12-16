import { currentLocale, t } from "../../shared/i18n.ts";
import { Cron } from "croner";
import type { Routine } from "../../shared/types.ts";

export function nextRoutine(routines: Routine[], timezone: string, now = new Date()): { routine: Routine; at: Date } | undefined {
  let next: { routine: Routine; at: Date } | undefined;
  for (const routine of routines) if (routine.active) for (const schedule of routine.schedules) {
    try {
      const at = new Cron(schedule, { timezone }).nextRun(now);
      if (at && (!next || at < next.at)) next = { routine, at };
    } catch { /* Invalid schedules have no calculable next run. */ }
  }
  return next;
}

export function formatNext(at: Date, timezone: string, now = new Date()): string {
  const date = (value: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
  const day = date(at);
  const [year, month, dayOfMonth] = date(now).split("-").map(Number);
  const tomorrow = new Date(Date.UTC(year!, month! - 1, dayOfMonth! + 1)).toISOString().slice(0, 10);
  const locale = currentLocale() === "en" ? "en-US" : "zh-CN";
  const time = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  if (day === date(now)) return t("今天 {time}", { time });
  if (day === tomorrow) return t("明天 {time}", { time });
  const md = new Intl.DateTimeFormat(locale, { timeZone: timezone, month: "short", day: "numeric" }).format(at);
  return `${md} ${time}`;
}

export function routineSummary(routines: Routine[], timezone: string, now = new Date()): string {
  if (!routines.length) return t("没有");
  const next = nextRoutine(routines, timezone, now);
  if (!next) return `${routines.length} ${t("个")} · ${routines.some((r) => r.active) ? t("无下次执行时间") : t("已暂停")}`;
  return `${routines.length} ${t("个")} · ${formatNext(next.at, timezone, now)}`;
}
