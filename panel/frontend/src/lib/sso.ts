// SSO 失败时后端跳回 /?sso_error=<固定错误码>，与 panel/oidc.go 一一对应
const MESSAGES = new Map(Object.entries({
  state: "SSO 登录已过期，请重试",
  denied: "SSO 登录被拒绝或已取消",
  provider: "SSO 服务暂不可用，请用密码登录",
  token: "SSO 身份校验未通过",
  not_allowed: "该 SSO 账号无权登录本面板",
  no_user: "没有可用的面板用户，请检查 OIDC_LOCAL_USER",
  server: "SSO 登录失败，请查看面板日志",
}));

export function ssoErrorMessage(search: string): string {
  const code = new URLSearchParams(search).get("sso_error");
  if (code === null) return "";
  return MESSAGES.get(code) ?? "SSO 登录失败";
}

/** 去掉地址里的 sso_error，保留其余参数 */
export function stripSsoError(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("sso_error");
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}
