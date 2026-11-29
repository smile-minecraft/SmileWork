import { useCallback, useSyncExternalStore } from "react";

/** 斷點需與 theme.css 的 @media 一致。 */
export const WIDE_QUERY = "(min-width: 1181px)";
export const COMPACT_QUERY = "(max-width: 860px)";
export const PHONE_QUERY = "(max-width: 640px)";

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}
