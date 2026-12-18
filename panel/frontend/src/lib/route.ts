import { useCallback, useEffect, useState } from "react";

// 极简 hash 路由：刷新保持当前页，浏览器前进/后退可用
export function useHashRoute<T extends string>(valid: readonly T[], fallback: T) {
  const parse = useCallback((): T => {
    const v = location.hash.replace(/^#\/?/, "").split("?")[0] as T;
    return valid.includes(v) ? v : fallback;
  }, [valid, fallback]);
  const [route, setRoute] = useState<T>(parse);

  useEffect(() => {
    const onHash = () => setRoute(parse());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [parse]);

  // query 用于跨页带筛选条件，如 navigate("rules", "q=hk-01")
  const navigate = useCallback((next: T, query = "") => {
    const target = `#/${next}${query ? `?${query}` : ""}`;
    if (location.hash !== target) location.hash = target.slice(1);
    setRoute(next);
  }, []);

  return [route, navigate] as const;
}

// 读写当前 hash 里 ? 后面的参数（筛选、搜索、排序），刷新或分享链接后保持
export function readHashParams(): URLSearchParams {
  const i = location.hash.indexOf("?");
  return new URLSearchParams(i >= 0 ? location.hash.slice(i + 1) : "");
}

export function writeHashParams(params: Record<string, string | null | undefined>) {
  const base = location.hash.split("?")[0] || "#/";
  const next = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) next.set(k, v);
  const qs = next.toString();
  const url = `${location.pathname}${location.search}${base}${qs ? `?${qs}` : ""}`;
  // replaceState 不触发 hashchange，也不会在浏览器历史里每敲一个字就多一条记录
  if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, "", url);
}
