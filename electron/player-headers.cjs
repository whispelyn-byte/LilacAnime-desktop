// Only the renderer knows which resolution won. Preparing a stream never activates it.
function createPlayerHeaders() {
  let active = null;
  function activate(stream) {
    active = null;
    if (!stream?.url || !/^https?:\/\//i.test(stream.url)) return;
    const url = new URL(stream.url);
    if (url.hostname === '127.0.0.1') return;
    const headers = { ...stream.headers };
    if (stream.referer) headers.Referer = stream.referer;
    const origins = new Set([url.origin]);
    for (const origin of stream.mediaOrigins || []) {
      if (typeof origin === 'string' && origin.startsWith('https://')) origins.add(origin);
    }
    active = { origin: url.origin, origins, headers };
  }
  function matches(details, windowId) {
    if (!active || windowId == null || details.webContentsId !== windowId ||
        !['xhr', 'media'].includes(details.resourceType)) return false;
    const url = new URL(details.url);
    return active.origins.has(url.origin);
  }
  function apply(details, windowId) {
    const headers = { ...details.requestHeaders };
    if (matches(details, windowId)) {
      const sameOrigin = new URL(details.url).origin === active.origin;
      for (const [name, value] of Object.entries(active.headers)) {
        if (!value || !/^(referer|origin|user-agent|cookie|authorization)$/i.test(name)) continue;
        if (!sameOrigin && /^(authorization|cookie)$/i.test(name)) continue;
        const existing = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
        headers[existing || name] = value;
      }
    }
    return headers;
  }
  return { activate, matches, apply };
}
module.exports = { createPlayerHeaders };
