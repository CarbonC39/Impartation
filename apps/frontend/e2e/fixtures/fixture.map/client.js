document.body.dataset.fixtureMapImported = 'true';

export default {
  mount() {},
  mountMap(ctx) {
    const data = document.body.dataset;
    data.fixtureMapMounts = String(Number(data.fixtureMapMounts ?? 0) + 1);
    ctx.onPlayerState(state => { data.fixtureMapPosition = String(state.x); });
    ctx.signal.addEventListener('abort', () => { data.fixtureMapAborted = 'true'; }, { once: true });
    return () => { data.fixtureMapCleanup = String(ctx.signal.aborted); };
  },
};
