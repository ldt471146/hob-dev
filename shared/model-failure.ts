/**
 * 这条提示是不是「上一轮模型没答完，可以接着跑」。
 * 会话里的提示按当时界面语言写成中文或英文，两种都认。
 */
export function isModelFailureNote(text: string): boolean {
  const value = text.trim();
  return /^未能回复：模型调用失败（/.test(value)
    || /^No reply: the model call failed \(/.test(value)
    || /无响应，已停止，可重新发送$/.test(value)
    || /did not respond and was stopped\. Send another message to retry\.$/.test(value);
}
