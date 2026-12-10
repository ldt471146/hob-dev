// 模型偶尔把内部推理连同 <thinking>…</thinking> 标签一起写进正文（该走思考通道的没走）。
// 那是它自己的草稿，不该出现在对话里：落盘和推送之前都过一遍这里。
//
// 只认**正文开头**的推理段：真正的漏出长这样——整条消息以 <thinking> 起头，写完推理才说正事。
// 正文中间出现这个标签（比如在讨论这个 bug、贴一段示例）不当成推理，免得把真内容删掉；
// 生产上就有一条这样的消息（g-32），按「全文有标签就删」的规则会被砍掉 140 个字。

const OPEN = "<thinking";
const CLOSE = "</thinking>";
/** 开头（可以有空白）一整段闭合的推理 */
const LEADING_BLOCK = /^\s*<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/i;
/** 开头一整段没闭合的推理：从标签起到结尾一起丢掉 */
const LEADING_OPEN = /^\s*<thinking\b[^>]*>?[\s\S]*$/i;

/**
 * 去掉正文开头的 <thinking>…</thinking> 段（可以有多个）：
 * 闭合的整段去掉，没闭合的从标签起到结尾一起丢掉（那是没写完的推理）。
 * 没有标签、或者标签在正文中间的，原样返回。
 */
export function stripThinking(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(LEADING_BLOCK, "");
    if (next === out) break;
    out = next;
  }
  return out.replace(LEADING_OPEN, "");
}

/** 开头（跳过空白）像是半个标签（"<thin"）就返回要攒着的长度；不是就 0。 */
function partialTag(text: string): number {
  const trimmed = text.replace(/^\s+/, "");
  const lower = trimmed.toLowerCase();
  for (let n = Math.min(OPEN.length - 1, lower.length); n > 0; n -= 1) {
    if (lower.startsWith(OPEN.slice(0, n)) && lower.length === n) return text.length;
  }
  return 0;
}

/**
 * 流式剥开头的 <thinking>：push 返回这一段能立刻给用户看的文字，flush 收尾。
 * 开头标签没闭合之前一个字都不推；开头不是推理的，攒的空白和文字一起照常推出去。
 */
export class ThinkingStream {
  private held = "";
  /** lead：只见到空白，还没开始说正事；open：在开头那段的 <thinking> 里；body：已经在说正事 */
  private state: "lead" | "open" | "body" = "lead";

  push(delta: string): string {
    if (!delta) return "";
    this.held += delta;
    let out = "";
    for (;;) {
      if (this.state === "body") {
        out += this.held;
        this.held = "";
        return out;
      }
      if (this.state === "open") {
        const end = this.held.toLowerCase().indexOf(CLOSE);
        if (end === -1) return out;
        this.held = this.held.slice(end + CLOSE.length);
        this.state = "lead";
        continue;
      }
      // lead：只有空白就先攒着，等看到下一个字再决定是不是推理段
      if (!this.held.trim()) return out;
      const lead = this.held.length - this.held.replace(/^\s+/, "").length;
      if (this.held.toLowerCase().startsWith(OPEN, lead)) {
        this.held = this.held.slice(lead + OPEN.length);
        this.state = "open";
        continue;
      }
      // 结尾像半个标签（"<thin"）就先攒着，下一段凑不成标签再照常推出去
      const keep = partialTag(this.held);
      if (keep) return out;
      this.state = "body";
    }
  }

  flush(): string {
    // 只攒了空白、或者推理段没闭合：都不给用户看
    const out = this.state === "body" ? this.held : "";
    this.held = "";
    this.state = "lead";
    return out;
  }
}
