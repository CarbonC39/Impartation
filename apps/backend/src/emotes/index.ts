import { includeDefaultEmotes, worldRoot } from '../world.js';
import { loadEmoteCatalog } from './loader.js';

export const loadedEmotes = loadEmoteCatalog({ worldRoot, includeDefault: includeDefaultEmotes });
