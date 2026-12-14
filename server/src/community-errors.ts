// 社区市场的错误类型：带 HTTP 状态码和稳定错误码，路由层统一映射成 { error, code }。
export class CommunityError extends Error {
  /** 附加数据（脚本清单、冲突建议名、预检缺了什么）：路由层原样放进响应体，前端不用解析文案。 */
  readonly extra?: Record<string, unknown>;
  constructor(readonly status: number, readonly code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "CommunityError";
    this.extra = extra;
  }
}
