import { defineServer, defineRoom } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import express, { type Response } from 'express';
import { toNodeHandler } from 'better-auth/node';
import { config, clientConfig, voiceConfig } from './config.js';
import { issueVoiceCredentials } from './voice-credentials.js';
import { worldRegistry, renderMaps, worldAssets, worldCovers, worldBgms, jukeboxLibrary } from './world.js';
import { matchesIfNoneMatch, resolveJukeboxFile } from './jukebox-library.js';
import { loadedPlugins } from './plugins/index.js';
import { resolvePluginAsset } from './plugins/loader.js';
import type { PluginArtifact } from './plugin-runtime.js';
import { loadedEmotes } from './emotes/index.js';
import { EMPTY_CUSTOM_CSS, resolveCustomCssPath } from './custom-css.js';

// Wait for plugin and world validation before evaluating modules that open the database.
for (const warning of loadedEmotes.warnings) console.warn(warning);
for (const warning of jukeboxLibrary.warnings) console.warn(warning);
const { db } = await import('./db.js');
const { SpaceRoom } = await import('./rooms/SpaceRoom.js');
const { auth, activeProfile, identityFromHeaders } = await import('./identity.js');
const { accountRoutes } = await import('./account-routes.js');
const { spaceQueueRoutes } = await import('./space-queue-routes.js');

function sendPluginArtifact(res: Response, artifact: PluginArtifact | undefined, contentType: string, version: unknown) {
  if (!artifact) { res.sendStatus(404); return; }
  res.setHeader('Content-Type', `${contentType}; charset=utf-8`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', version === artifact.hash ? 'public, max-age=31536000, immutable' : 'no-store');
  res.send(artifact.code);
}

export const server = defineServer({
  transport: new WebSocketTransport(),
  rooms: { space: defineRoom(SpaceRoom).filterBy(['spaceId']) },
  express: app => {
    app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
    const handleAuth = toNodeHandler(auth);
    const identityRoutes = new Map([
      ['/sign-in/username', 'POST'], ['/get-session', 'GET'], ['/sign-out', 'POST'],
      ['/reset-password', 'POST'],
    ]);
    app.all('/api/auth/*splat', (req, res) => {
      if (identityRoutes.get(req.path.slice('/api/auth'.length)) !== req.method) {
        res.status(404).json({ error: 'Unknown identity endpoint' });
        return;
      }
      return handleAuth(req, res);
    });
    app.use('/api', express.json({ limit: '16kb', strict: false }));
    app.get('/api/emotes/manifest', (_req, res) => { res.json(loadedEmotes.manifest); });
    app.get('/api/emotes/:packId/:emoteId', (req, res) => {
      const entry = loadedEmotes.byQualifiedId.get(`${req.params.packId}:${req.params.emoteId}`);
      if (!entry) { res.sendStatus(404); return; }
      res.setHeader('Content-Type', entry.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', req.query.v === entry.contentHash ? 'public, max-age=31536000, immutable' : 'no-store');
      // The catalog already filters hidden entries. The configured world path can itself be hidden.
      res.sendFile(entry.filePath, { dotfiles: 'allow' });
    });
    app.use('/api/emotes', (_req, res) => { res.sendStatus(404); });
    app.get('/api/jukebox/:collection/:trackId', (req, res) => {
      const entry = resolveJukeboxFile(jukeboxLibrary.files, req.params.collection, req.params.trackId);
      if (!entry) { res.sendStatus(404); return; }
      res.setHeader('Content-Type', entry.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', entry.etag);
      res.setHeader('Cache-Control', req.query.v === entry.contentHash ? 'public, max-age=31536000, immutable' : 'no-store');
      if ((req.method === 'GET' || req.method === 'HEAD') && matchesIfNoneMatch(req.headers['if-none-match'], entry.etag)) {
        res.status(304).end();
        return;
      }
      // The library already filters hidden entries. The configured world path can itself be hidden.
      res.sendFile(
        entry.filePath,
        { dotfiles: 'allow', etag: false, lastModified: false, cacheControl: false },
        (error: (NodeJS.ErrnoException & { status?: number; statusCode?: number; headers?: Record<string, string> }) | undefined) => {
          if (!error || res.headersSent || res.destroyed || error.code === 'ECONNABORTED') return;
          res.setHeader('Cache-Control', 'no-store');
          res.removeHeader('ETag');
          res.removeHeader('Accept-Ranges');
          if (error.headers) {
            for (const [key, value] of Object.entries(error.headers)) {
              res.setHeader(key, value);
            }
          }
          res.status(error.statusCode ?? error.status ?? 500).end();
        },
      );
    });
    app.use('/api/jukebox', (_req, res) => { res.sendStatus(404); });
    app.get('/api/plugins/manifest', (_req, res) => { res.json(loadedPlugins.manifestResponse); });
    app.get('/api/plugins/:id/client.js', (req, res) => {
      sendPluginArtifact(res, loadedPlugins.plugins.get(req.params.id)?.client, 'text/javascript', req.query.v);
    });
    app.get('/api/plugins/:id/style.css', (req, res) => {
      sendPluginArtifact(res, loadedPlugins.plugins.get(req.params.id)?.style, 'text/css', req.query.v);
    });
    app.get('/api/plugins/:id/assets/*assetPath', (req, res) => {
      const { id, assetPath } = req.params;
      const key = Array.isArray(assetPath) ? assetPath.join('/') : String(assetPath ?? '');
      const file = resolvePluginAsset(loadedPlugins.plugins.get(id), key);
      if (!file) { res.sendStatus(404); return; }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(file, { dotfiles: 'allow' });
    });
    app.use('/api/plugins', (_req, res) => { res.sendStatus(404); });
    app.use('/api', spaceQueueRoutes);
    app.get('/api/world', (_req, res) => { res.json(worldRegistry); });
    app.get('/api/world/covers/:spaceId', (req, res) => {
      const file = worldCovers.get(req.params.spaceId);
      if (!file) { res.sendStatus(404); return; }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(file);
    });
    app.get('/api/occupancy', (_req, res) => { res.json(SpaceRoom.occupancy()); });
    app.get('/api/client-config', (_req, res) => { res.json(clientConfig); });
    app.get('/api/custom.css', async (_req, res) => {
      const customCssPath = await resolveCustomCssPath(config.WORLD_ROOT);
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      if (!customCssPath) {
        res.status(200).send(EMPTY_CUSTOM_CSS);
        return;
      }
      res.sendFile(customCssPath, { dotfiles: 'allow' });
    });
    app.get('/api/voice-config', (_req, res) => { res.json(voiceConfig); });
    app.get('/api/voice-credentials', async (req, res) => {
      const headers = new Headers();
      if (req.headers.cookie) headers.set('cookie', req.headers.cookie);
      const identity = await identityFromHeaders(headers);
      if (!identity || !await activeProfile(identity)) { res.sendStatus(401); return; }
      res.json(issueVoiceCredentials(identity.userId));
    });
    app.get('/api/maps/:id/map.json', (req, res) => {
      const map = renderMaps.get(req.params.id);
      if (!map) { res.sendStatus(404); return; }
      res.json(map);
    });
    app.get('/api/maps/:id/bgm', (req, res) => {
      const file = worldBgms.get(req.params.id);
      if (!file) { res.sendStatus(404); return; }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(file, { dotfiles: 'allow' });
    });
    app.get('/api/maps/:id/assets/:asset', (req, res) => {
      const file = worldAssets.get(`${req.params.id}/${req.params.asset}`);
      if (!file) { res.sendStatus(404); return; }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(file);
    });
    app.use('/api', accountRoutes);
    app.get('/health', (_req, res) => {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok' });
    });
    if (config.FRONTEND_DIST_PATH) {
      app.get('/login', (_req, res) => { res.sendFile('index.html', { root: config.FRONTEND_DIST_PATH }); });
      app.use(express.static(config.FRONTEND_DIST_PATH));
    }
  },
});
export default server;
