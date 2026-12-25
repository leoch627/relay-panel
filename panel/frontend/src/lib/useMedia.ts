import { useCallback, useSyncExternalStore } from "react";

export function useMedia(query: string): boolean {
  const subscribe = useCallback((fn: () => void) => {
    const m = window.matchMedia(query);
    m.addEventListener("change", fn);
    return () => m.removeEventListener("change", fn);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}

/** 除去侧栏后还放得下完整表格和线路图的宽度，不够就换成卡片或列表 */
export const WIDE = "(min-width: 1280px)";
