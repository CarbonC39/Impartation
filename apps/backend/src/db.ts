import { config } from './config.js';
import { openDatabase } from './database.js';

export { openDatabase } from './database.js';
export const db = openDatabase(config.DATABASE_PATH);
