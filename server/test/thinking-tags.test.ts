import { describe, expect, it } from "vitest";
import { stripThinking, ThinkingStream } from "../../shared/thinking-tags.ts";

describe("剥掉 <thinking> 段", () => {
  it("开头的推理段去掉，后面的正文照旧", () => {
    expect(stripThinking("<thinking>先看日志，再改代码</thinking>好了，修完了。")).toBe("好了，修完了。");
    expect(stripThinking("\n<thinking>内部推理</thinking>\n正文第一行")).toBe("\n正文第一行");
  });

  it("开头连着几段推理都去掉，后面的字留着", () => {
    expect(stripThinking("<thinking>一</thinking><thinking>二</thinking>正文")).toBe("正文");
  });

  it("没闭合的开头段从标签起到结尾一起丢掉（那是没写完的推理）", () => {
    expect(stripThinking("<thinking>整段都是推理，没写完")).toBe("");
    expect(stripThinking("  <thinking>缩进也算开头\n推理没写完")).toBe("");
  });

  it("正文中间提到这个标签不当成推理：那是真内容，删了就是误伤", () => {
    const quoting = "查清了：模型内部的 `<thinking>` 推理被当普通消息存进了群时间线，要剥掉。";
    expect(stripThinking(quoting)).toBe(quoting);
    const closed = "示例长这样：<thinking>推理</thinking>，前面还有字。";
    expect(stripThinking(closed)).toBe(closed);
  });

  it("没有标签的文字原样返回", () => {
    const plain = "今天把登录页改完了，顺手修了两个小问题。\n第二行也留着。";
    expect(stripThinking(plain)).toBe(plain);
    // 只是提到 thinking 这个词、不是标签
    expect(stripThinking("我在 thinking 这件事要不要现在做")).toBe("我在 thinking 这件事要不要现在做");
    expect(stripThinking("")).toBe("");
  });

  it("大小写和带属性的标签也认", () => {
    expect(stripThinking("<Thinking>内部</Thinking>结果")).toBe("结果");
    expect(stripThinking('<thinking level="high">内部</thinking>结果')).toBe("结果");
  });

  it("开头只有空白、没有正文：什么都不剩", () => {
    expect(stripThinking("<thinking>只有推理</thinking>")).toBe("");
  });
});

describe("流式剥 <thinking>：不把半截推理推给前端", () => {
  const run = (chunks: string[], flush = true): string => {
    const stream = new ThinkingStream();
    const out = chunks.map((chunk) => stream.push(chunk)).join("");
    return out + (flush ? stream.flush() : "");
  };

  it("一个字一个字地来，标签跨片段也认得出来", () => {
    const text = "<thinking>内部推理，不该给用户看</thinking>真正的回答";
    const chunks = [...text];
    expect(run(chunks)).toBe("真正的回答");
  });

  it("标签没闭合时先攒着，不写半截进去", () => {
    const stream = new ThinkingStream();
    expect(stream.push("<thinking>还在想")).toBe("");
    expect(stream.push("，再想想")).toBe("");
    // 一直没闭合：收尾时整段丢掉
    expect(stream.flush()).toBe("");
  });

  it("标签闭合之后才把后面的字推出来", () => {
    const stream = new ThinkingStream();
    expect(stream.push("<thin")).toBe("");
    expect(stream.push("king>内部")).toBe("");
    expect(stream.push("</thinking>")).toBe("");
    expect(stream.push("回答")).toBe("回答");
    expect(stream.flush()).toBe("");
  });

  it("正文已经开始了，后面再出现标签就当普通文字（和 stripThinking 一致，不误删）", () => {
    const stream = new ThinkingStream();
    expect(stream.push("先说一句")).toBe("先说一句");
    expect(stream.push("<thinking>")).toBe("<thinking>");
    expect(stream.push("这不是推理")).toBe("这不是推理");
    expect(stream.flush()).toBe("");
  });

  it("开头是空白时先攒着，等看到正事再一起推", () => {
    const stream = new ThinkingStream();
    expect(stream.push("\n\n")).toBe("");
    expect(stream.push("正文")).toBe("\n\n正文");
  });

  it("普通文字不受影响，结尾像半个标签的字先攒着", () => {
    expect(run(["今天", "改完了", "。"])).toBe("今天改完了。");
    const stream = new ThinkingStream();
    // 结尾的 "<thi" 可能是标签的开头，先不推；下一段凑不成标签就照常推出去
    expect(stream.push("对比 a<b 和 c")).toBe("对比 a<b 和 c");
    expect(stream.push("d")).toBe("d");
  });
});
