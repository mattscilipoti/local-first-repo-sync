// The browser hooks RepoSync needs, kept out of the core so the core never touches globals.
// Usage: new RepoSync({ ...browserHooks(), appId, Y, doc, storage: localStorage })

/** { isHidden, subscribeToWake } for a browser window: sync when the page becomes visible or the network returns. */
export function browserHooks(win = globalThis) {
  return {
    isHidden: () => Boolean(win.document?.hidden),
    subscribeToWake(callback) {
      const onVisible = () => {
        if (!win.document.hidden) callback();
      };
      win.document?.addEventListener("visibilitychange", onVisible);
      win.addEventListener?.("online", callback);
      return () => {
        win.document?.removeEventListener("visibilitychange", onVisible);
        win.removeEventListener?.("online", callback);
      };
    },
  };
}
