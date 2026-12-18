/**
 * The `state` of a Yjs document, for RepoSync's `state` option: what `new RepoSync({ Y, doc })` builds for you.
 * It is exported so an app can see what a state is made of, and so an app that wraps a Yjs document can reuse it.
 *
 * Y is the app's own Yjs module (a peer dependency, so the package never imports it). repositoryOrigin marks the
 * merges that came from the repository: Yjs reports them as updates too, and they must not be published back (R8).
 */
export function yjsState({ Y, doc, repositoryOrigin = "repo-sync" }) {
  return {
    encode: () => Y.encodeStateAsUpdate(doc),
    merge: (bytes) => Y.applyUpdate(doc, bytes, repositoryOrigin),
    subscribe: (onLocalChange) => {
      const onUpdate = (_update, origin) => {
        if (origin !== repositoryOrigin) onLocalChange();
      };
      doc.on("update", onUpdate);
      return () => doc.off("update", onUpdate);
    },
  };
}
