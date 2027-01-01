export function mountPluginStyle(root: ShadowRoot, href: string | undefined, signal: AbortSignal): Promise<void> {
  if (!href || signal.aborted) return Promise.resolve();
  const stylesheet = root.ownerDocument.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = href;

  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const cleanup = () => {
      listeners.abort();
      clearTimeout(timeout);
    };
    const remove = () => {
      stylesheet.remove();
      cleanup();
      resolve();
    };
    const fail = () => {
      cleanup();
      stylesheet.remove();
      signal.removeEventListener('abort', remove);
      reject(new Error(`Plugin stylesheet load failed: ${href}`));
    };
    const timeout = setTimeout(fail, 10_000);
    stylesheet.addEventListener('load', () => {
      cleanup();
      resolve();
    }, options);
    stylesheet.addEventListener('error', fail, options);
    signal.addEventListener('abort', remove, { once: true });
    // An external sheet keeps the original URL as the base for plugin assets and lets
    // the browser coalesce concurrent requests and reuse the immutable response.
    root.prepend(stylesheet);
  });
}
