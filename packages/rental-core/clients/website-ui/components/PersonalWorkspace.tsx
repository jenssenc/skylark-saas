/** 本人订单索引可跨空间。普通跳转沿原会话换发，外部链接只定位服务，须本人选择后才切换。 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { CLIENT_API_VERSION, type ClientMembershipStatusResponse } from "@rental-os/shared";
import { useAuth } from "../AuthContext";
import { useSite } from "../SiteContext";
import { captureCustomerHostSession, sessionApi } from "../data/authClient";
import { validId, waitlistLoginParams } from "../waitlist/entry";
import { cycleLoginPath } from "../cycles/entry";
import { PageState } from "./PageState";

export function orderPath(id: string, workspaceCode?: string) {
  const path = "/orders/" + encodeURIComponent(id);
  return workspaceCode ? path + "?" + new URLSearchParams({ service: workspaceCode }) : path;
}

export function orderLoginPath(id?: string, service?: string, renew = false) {
  const query = new URLSearchParams({ redirect: id ? orderPath(id) : "/orders" });
  if (validId(service)) query.set("service", service);
  if (renew) query.set("reauth", "1");
  return "/login?" + query;
}

export function waitlistRenewPath(params: URLSearchParams, service?: string) {
  const query = waitlistLoginParams(params, true);
  query.set("redirect", "/account");
  query.set("reauth", "1");
  if (!params.has("service") && validId(service)) query.set("service", service);
  return "/login?" + query;
}

type Service = Pick<ClientMembershipStatusResponse["workspaces"][number], "workspaceCode" | "workspaceName">;

/** 只读本人当前可切换的服务。旧登录记录可能早于服务发布，旧提醒也可能只带机会号。 */
export async function readPersonalWorkspaces(owner: NonNullable<ReturnType<typeof captureCustomerHostSession>>) {
  if (!owner.current()) return;
  const me: Partial<ClientMembershipStatusResponse> = await sessionApi.me();
  if (!owner.current() || me.apiVersion !== CLIENT_API_VERSION || me.customerType !== "personal"
    || me.customerId !== owner.customerId || me.accountStatus !== "active" || me.workspace?.workspaceCode !== owner.workspaceCode
    || !Array.isArray(me.workspaces) || me.workspaces.some(row => !validId(row?.workspaceCode) || typeof row.workspaceName !== "string")) return;
  return me.workspaces.map(({ workspaceCode, workspaceName }) => ({ workspaceCode, workspaceName }));
}

export function usePersonalWorkspaceSwitch(services?: Service[]) {
  const { tenantCode, language } = useSite();
  const { session, workspaces, switchWorkspace } = useAuth();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState<{ identity: string; code: string; name: string }>();
  const { key } = useLocation();
  const active = useRef<string | undefined>(undefined), pending = useRef(false);
  useLayoutEffect(() => {
    active.current = key;
    setError("");
    setVerified(undefined);
    setSwitching(false);
    pending.current = false;
    return () => { active.current = undefined; };
  }, [key]);
  const serviceName = (code: string) => {
    const cached = (services ?? workspaces).find(row => row.workspaceCode === code);
    if (cached) return cached.workspaceName || code;
    const owner = captureCustomerHostSession();
    if (owner?.current() && verified?.identity === owner.identity && verified.code === code) return verified.name;
  };
  const enter = async (code: string, expectedIdentity?: string) => {
    if (pending.current || active.current !== key) return false;
    const owner = captureCustomerHostSession();
    const unavailable = language === "en" ? "This service is unavailable. Check your account and try again." : "暂时无法进入该服务，请核对当前账号后重试。";
    if (!owner?.current() || owner.tenantCode !== tenantCode || owner.customerId !== session?.customer.customerId
      || owner.workspaceCode !== session.workspace?.workspaceCode || (expectedIdentity && owner.identity !== expectedIdentity)
      || !validId(code)) {
      setError(unavailable);
      return false;
    }
    if (code === owner.workspaceCode) return true;
    pending.current = true;
    setSwitching(true);
    setError("");
    try {
      // 登录后可能发布新服务。仅从原本人投影核对，不把索引、链接或公开目录当成可切换授权。
      if (!serviceName(code)) {
        const available = await readPersonalWorkspaces(owner);
        if (active.current !== key || !owner.current()) return false;
        const target = available?.find(row => row.workspaceCode === code);
        if (!target) throw new Error(unavailable);
        // 本人索引的点击已选择目标。直接链接只展示服务名称，待本人确认后再换发。
        if (!expectedIdentity) {
          setVerified({ identity: owner.identity, code, name: target.workspaceName || code });
          return false;
        }
      }
      await switchWorkspace(code);
      // 换发产生新的会话代次。只在原本人和商户一致、服务端已绑定目标空间后继续。
      const next = captureCustomerHostSession();
      if (!next?.current() || next.tenantCode !== owner.tenantCode || next.customerId !== owner.customerId
        || next.workspaceCode !== code) throw new Error(unavailable);
      return active.current === key;
    } catch {
      if (active.current === key && owner.current()) {
        setVerified(undefined);
        setError(unavailable);
      }
      return false;
    } finally {
      if (active.current === key) {
        pending.current = false;
        setSwitching(false);
      }
    }
  };
  return { enter, switching, error, serviceName };
}

export function PersonalWorkspace({ children, services }: { children: ReactNode; services?: Service[] }) {
  const { href, language } = useSite();
  const { currentWorkspace, session } = useAuth();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const { enter, switching, error, serviceName } = usePersonalWorkspaceSwitch(services);
  const values = params.getAll("service");
  if (!values.length) return children;
  const en = language === "en";
  const code = values.length === 1 && validId(values[0]) && session?.customer.customerType === "personal" ? values[0] : undefined;
  if (code && code === currentWorkspace?.workspaceCode) return children;
  const target = code && serviceName(code);
  const login = params.get("section") === "waitlist" && pathname === "/account" ? waitlistRenewPath(params)
    : params.get("section") === "cycles" && pathname === "/account" ? cycleLoginPath(params, true)
    : "/login?" + new URLSearchParams({ redirect: pathname, reauth: "1", service: code ?? "" });
  return <PageState title={target ? (en ? "Switch service to continue" : "切换服务后继续")
    : (en ? "Check your access to this service" : "核对所属服务")}
    error={!!error || !code} description={error || (!code ? (en ? "This service is unavailable." : "当前账号暂时无法进入该服务。")
      : !target ? (en ? "The service is missing from this session. Refresh your list or sign in again." : "当前登录的服务列表中找不到此服务。请刷新列表或重新登录。") : undefined)}>
    {code && <button type="button" className="button button-dark" disabled={switching}
      onClick={() => void enter(code)}>{target ? (en ? "Switch to " : "切换至") + target : (en ? "Refresh services" : "刷新服务列表")}</button>}
    {code && !switching && (!target || error) && <Link className="button button-outline" to={href(login)}>
      {en ? "Sign in again and return" : "重新登录并返回"}</Link>}
    {params.has("item") ? <Link className="button button-outline" to={href("/products")}>{en ? "Back to products" : "返回商品目录"}</Link>
      : params.get("section") === "waitlist" ? <Link className="button button-outline" to={href("/account?section=waitlist")}>{en ? "My waitlist" : "我的候补"}</Link>
      : params.get("section") === "cycles" ? <Link className="button button-outline" to={href("/account?section=cycles")}>{en ? "Recurring agreements" : "周期协议"}</Link>
      : <Link className="button button-outline" to={href("/orders")}>{en ? "My orders" : "我的订单"}</Link>}
  </PageState>;
}
