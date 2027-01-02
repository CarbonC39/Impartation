import { realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema, parseEnabledPlugins } from './config-schema.js';
import { loadJukeboxLibrary } from './jukebox-library.js';
import { buildInteractionDefinitions, scanPluginsStatic } from './plugins/loader.js';
import { validatePluginWorld } from './plugins/world-validation.js';
import { loadWorldRegistry } from './world-loader.js';
import { loadEmoteCatalog } from './emotes/loader.js';

export type ParsedWorldCliArgs =
  | { kind: 'help' }
  | { kind: 'validate'; worldRoot: string; registryPath: string; enabledPlugins: string[] };

export interface WorldCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export const DEFAULT_WORLD_REGISTRY_PATH = fileURLToPath(
  new URL('../../../assets/maps/registry.json', import.meta.url),
);

export function formatWorldCliUsage(): string {
  return [
    'Usage:',
    '  npm run validate:world',
    '  npm run validate:world -- --world <dir>',
    '  npm run validate:world -- --registry <file>',
    '  npm run validate:world -- <path>',
    '  node apps/backend/build/world-cli.js [--world <dir> | --registry <file> | <path>]',
    '',
    'Options:',
    '  --world <dir>      Validate <dir>/registry.json with world root set to <dir>',
    '  --registry <file>  Validate <file> with world root set to dirname(<file>)',
    '  --plugins <ids>    Validate a comma-separated list of external world plugins (overrides ENABLED_PLUGINS)',
    '  <path>             Existing directory -> --world <path>; otherwise -> --registry <path>',
    '  -h, --help         Show this help message',
    '',
    'Environment:',
    '  WORLD_DIR          World directory when no path argument is supplied',
    '  ENABLED_PLUGINS    Comma-separated external plugin IDs when --plugins is absent',
  ].join('\n');
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function parseWorldCliArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ParsedWorldCliArgs {
  let worldDirArg: string | undefined;
  let registryArg: string | undefined;
  let pluginsArg: string | undefined;
  let positionalArg: string | undefined;
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (!positionalOnly) {
      if (arg === '--') {
        positionalOnly = true;
        continue;
      }

      if (arg === '-h' || arg === '--help') {
        return { kind: 'help' };
      }

      if (arg === '--world' || arg.startsWith('--world=')) {
        if (worldDirArg !== undefined) {
          throw new CliUsageError('--world cannot be specified more than once');
        }
        const value = arg === '--world' ? args[++index] : arg.slice('--world='.length);
        if (!value || !value.trim()) {
          throw new CliUsageError('Missing value for --world');
        }
        worldDirArg = value;
        continue;
      }

      if (arg === '--registry' || arg.startsWith('--registry=')) {
        if (registryArg !== undefined) {
          throw new CliUsageError('--registry cannot be specified more than once');
        }
        const value = arg === '--registry' ? args[++index] : arg.slice('--registry='.length);
        if (!value || !value.trim()) {
          throw new CliUsageError('Missing value for --registry');
        }
        registryArg = value;
        continue;
      }

      if (arg === '--plugins' || arg.startsWith('--plugins=')) {
        if (pluginsArg !== undefined) throw new CliUsageError('--plugins cannot be specified more than once');
        const value = arg === '--plugins' ? args[++index] : arg.slice('--plugins='.length);
        if (value === undefined || value.startsWith('--')) throw new CliUsageError('Missing value for --plugins');
        pluginsArg = value;
        continue;
      }

      if (arg.startsWith('-')) {
        throw new CliUsageError(`Unknown option: ${arg}`);
      }
    }

    if (positionalArg !== undefined) {
      throw new CliUsageError(`Unexpected extra argument: ${arg}`);
    }
    if (!arg.trim()) {
      throw new CliUsageError('Path argument must not be empty');
    }
    positionalArg = arg;
  }

  if (worldDirArg !== undefined && registryArg !== undefined) {
    throw new CliUsageError('Cannot specify both --world and --registry');
  }

  if (positionalArg !== undefined && (worldDirArg !== undefined || registryArg !== undefined)) {
    throw new CliUsageError('Cannot combine a positional path with --world or --registry');
  }

  const pluginList = pluginsArg ?? env.ENABLED_PLUGINS ?? '';
  const enabledPlugins = parseEnabledPlugins(pluginList);
  if (worldDirArg !== undefined) {
    const worldRoot = resolve(cwd, worldDirArg);
    return {
      kind: 'validate',
      enabledPlugins,
      worldRoot,
      registryPath: join(worldRoot, 'registry.json'),
    };
  }

  if (registryArg !== undefined) {
    const registryPath = resolve(cwd, registryArg);
    return {
      kind: 'validate',
      enabledPlugins,
      worldRoot: dirname(registryPath),
      registryPath,
    };
  }

  if (positionalArg !== undefined) {
    const resolved = resolve(cwd, positionalArg);
    if (isExistingDirectory(resolved)) {
      return {
        kind: 'validate',
        enabledPlugins,
        worldRoot: resolved,
        registryPath: join(resolved, 'registry.json'),
      };
    }
    return {
      kind: 'validate',
      enabledPlugins,
      worldRoot: dirname(resolved),
      registryPath: resolved,
    };
  }

  const envWorldDir = env.WORLD_DIR?.trim() ?? '';
  if (envWorldDir) {
    const worldRoot = resolve(cwd, envWorldDir);
    return {
      kind: 'validate',
      enabledPlugins,
      worldRoot,
      registryPath: join(worldRoot, 'registry.json'),
    };
  }

  return {
    kind: 'validate',
    enabledPlugins,
    worldRoot: dirname(DEFAULT_WORLD_REGISTRY_PATH),
    registryPath: DEFAULT_WORLD_REGISTRY_PATH,
  };
}

export async function runWorldCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<WorldCliResult> {
  let parsed: ParsedWorldCliArgs;
  try {
    parsed = parseWorldCliArgs(args, env, cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${message}\n\n${formatWorldCliUsage()}\n`,
    };
  }

  if (parsed.kind === 'help') {
    return {
      exitCode: 0,
      stdout: `${formatWorldCliUsage()}\n`,
      stderr: '',
    };
  }

  try {
    const plugins = scanPluginsStatic(parsed.worldRoot, parsed.enabledPlugins);
    const definitions = buildInteractionDefinitions(plugins);
    const loaded = loadWorldRegistry(parsed.registryPath, definitions, {
      worldRoot: parsed.worldRoot,
    });
    const hostOrigin = new URL(configSchema.shape.IDENTITY_BASE_URL.parse(env.IDENTITY_BASE_URL)).origin;
    const validated = validatePluginWorld(plugins, loaded.registry, hostOrigin);
    const emotes = loadEmoteCatalog({ worldRoot: loaded.worldRoot, includeDefault: loaded.includeDefaultEmotes });
    const jukebox = await loadJukeboxLibrary(loaded.worldRoot, loaded.registry);
    const warnings = [...emotes.warnings, ...jukebox.warnings];
    const spaceIds = loaded.registry.spaces.map(space => space.id);
    const mapSummaries = loaded.registry.maps.map(
      map => `${map.id} (${map.world.width}x${map.world.height}px) [${map.world.tileSize}x${map.world.tileSize} tiles]`,
    );
    const activePlugins = plugins
      .map(plugin => plugin.manifest.id)
      .filter(id => validated.referencedPluginIds.has(id));
    const totalHostedAssets = loaded.assets.size + loaded.covers.size + loaded.bgms.size;

    const lines = [
      'World validation passed.',
      `  World root: ${loaded.worldRoot}`,
      `  Registry:   ${parsed.registryPath}`,
      `  Spaces (${spaceIds.length}): ${spaceIds.join(', ')}`,
      `  Maps (${mapSummaries.length}): ${mapSummaries.join(', ')}`,
      `  Plugins (${activePlugins.length}): ${activePlugins.join(', ')}`,
      `  Assets: ${loaded.assets.size} map asset(s), ${loaded.covers.size} cover(s), ${loaded.bgms.size} bgm track(s) (${totalHostedAssets} total)`,
      `  Emotes: ${emotes.manifest.packs.length} pack(s), ${emotes.byQualifiedId.size} emote(s)`,
    ];
    const jukeboxEntries = Object.entries(jukebox.collections);
    if (jukeboxEntries.length > 0) {
      const summary = jukeboxEntries.map(([name, tracks]) => `${name} (${tracks.length} track(s))`).join(', ');
      lines.push(`  Jukebox: ${jukeboxEntries.length} collection(s), ${jukebox.files.size} track(s): ${summary}`);
    }

    return {
      exitCode: 0,
      stdout: `${lines.join('\n')}\n`,
      stderr: warnings.length ? `${warnings.join('\n')}\n` : '',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      stdout: '',
      stderr: `World validation failed: ${message}\n`,
    };
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(entry)) === realpathSync(selfPath);
  } catch {
    return resolve(entry) === selfPath;
  }
}

if (isDirectExecution()) {
  // When invoked via `npm run validate:world -w @impartation/backend -- ./world`, npm switches cwd
  // to the workspace directory while recording the caller's shell directory in INIT_CWD.
  const defaultCwd = process.env.INIT_CWD && process.env.npm_lifecycle_event
    ? process.env.INIT_CWD
    : process.cwd();
  const result = await runWorldCli(process.argv.slice(2), process.env, defaultCwd);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
