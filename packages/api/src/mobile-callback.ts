// Keep this module free of Node dependencies for Expo.
export const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;

/** Preserve the configured URI byte for byte, including its existing query. */
export function mobileCallbackPrefix(uri: string): string | null {
  if (/[\s#\\\u0000-\u001f\u007f]/.test(uri)) return null;
  const question = uri.indexOf('?');
  const base = question === -1 ? uri : uri.slice(0, question);
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/@?]+(?:\/.*)?$/i.test(base)) return null;

  try {
    decodeURIComponent(uri);
    if (question === -1) return `${uri}?`;
    for (const part of uri.slice(question + 1).split('&')) {
      const key = decodeURIComponent(part.split('=', 1)[0]!.replace(/\+/g, ' '));
      if (key === 'code' || key === 'state') return null;
    }
    return uri.endsWith('?') && question === uri.length - 1 ? uri : `${uri}&`;
  } catch {
    return null;
  }
}

export function parseMobileCallback(url: string, redirectUri: string): { code: string; state: string } | null {
  const prefix = mobileCallbackPrefix(redirectUri);
  if (!prefix || !url.startsWith(prefix)) return null;
  // The server appends exactly these two opaque parameters in this order.
  const match = /^code=([A-Za-z0-9_-]{20,200})&state=([A-Za-z0-9_-]{20,200})$/.exec(url.slice(prefix.length));
  if (!match || match[0].length !== url.length - prefix.length) return null;
  return { code: match[1]!, state: match[2]! };
}
