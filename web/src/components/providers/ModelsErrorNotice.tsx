// 模型服务读不出来时的警示条：错误本身由服务端写成一句人话（含服务商名），这里只补一句怎么处理。
import { t } from "../../../../shared/i18n.ts";

export function ModelsErrorNotice({ error }: { error?: string }) {
  if (!error) return null;
  return (
    <div className="badline ms-models-error" role="alert">
      <div>{error}</div>
      <div className="note">{t("修好服务商设置后刷新页面即可。")}</div>
    </div>
  );
}
