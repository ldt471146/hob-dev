/**
 * 通知（Web Push）写接口的标记头：设置页改总开关、事件开关、按 id 退订时带上，
 * 服务端拿它挡跨站表单（只做同源校验的旧接口不带）。
 *
 * 值必须和服务端 server/src/push.ts 里的 PUSH_WRITE_HEADER / PUSH_WRITE_HEADER_VALUE 一致。
 */
export const PUSH_WRITE_HEADER = "X-Hob-Push-Request";
export const PUSH_WRITE_HEADER_VALUE = "1";
