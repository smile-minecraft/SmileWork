const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** 只放行 http、https、mailto 與相對連結；其餘（含以控制字元偽裝的 scheme）一律回傳 null。 */
export function safeHref(raw: string): string | null {
  // 瀏覽器解析網址時會忽略控制字元與空白，檢查前要先拿掉。
  const href = raw.replace(/[\p{Cc}\p{Cf}\p{Z}]/gu, "");
  if (href === "") return null;
  const scheme = href.match(/^([a-z][a-z0-9+.-]*:)/i)?.[1];
  if (scheme) return SAFE_SCHEMES.has(scheme.toLowerCase()) ? href : null;
  // 反斜線與 // 開頭會被當成跨站網址，不屬於相對連結。
  if (/^[/\\]{2}/.test(href)) return null;
  return href;
}
