import type { ClientPluginAudioControls, ClientPluginMusicStatus } from '@impartation/shared';

export function scopePluginAudio(
  audio: ClientPluginAudioControls,
  isLive: () => boolean,
): { controls: ClientPluginAudioControls; release: () => void } {
  const musicSources = new Set<string>();
  const ducks = new Set<() => void>();
  const statusUnsubs = new Set<() => void>();
  const controls: ClientPluginAudioControls = {
    playSfx: name => { if (isLive()) audio.playSfx(name); },
    isSfxAudible: () => isLive() && audio.isSfxAudible(),
    duckMusic: weight => {
      if (!isLive()) return () => {};
      const unduck = audio.duckMusic(weight);
      const release = () => { if (ducks.delete(release)) unduck(); };
      ducks.add(release);
      return release;
    },
    setMusicTrack: audio.setMusicTrack ? (sourceId, track) => {
      if (!isLive()) return;
      audio.setMusicTrack?.(sourceId, track);
      if (track) musicSources.add(sourceId);
      else musicSources.delete(sourceId);
    } : undefined,
    onMusicStatus: audio.onMusicStatus ? listener => {
      if (!isLive()) return () => {};
      const wrapped = (status: ClientPluginMusicStatus) => {
        if (isLive()) listener(status);
      };
      const unsubscribe = audio.onMusicStatus!(wrapped);
      if (!isLive()) {
        unsubscribe();
        return () => {};
      }
      const release = () => {
        if (statusUnsubs.delete(release)) unsubscribe();
      };
      statusUnsubs.add(release);
      return release;
    } : undefined,
    retryPlayback: audio.retryPlayback ? () => {
      if (isLive()) audio.retryPlayback?.();
    } : undefined,
  };
  return {
    controls,
    release: () => {
      for (const unsubscribe of [...statusUnsubs]) unsubscribe();
      statusUnsubs.clear();
      for (const unduck of [...ducks]) unduck();
      ducks.clear();
      for (const source of musicSources) audio.setMusicTrack?.(source, null);
      musicSources.clear();
    },
  };
}
