// 社区市场的错误类型：带 HTTP 状态码和稳定错误码，路由层统一映射成 { error, code }。
export class CommunityError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "CommunityError";
  }
}
