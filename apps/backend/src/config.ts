import { loadConfig } from './config-schema.js';

export { loadConfig } from './config-schema.js';
export const { config, voiceConfig, voiceTurnUrls } = loadConfig(process.env);
