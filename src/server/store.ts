import fs from 'node:fs';
import path from 'node:path';
import { createSeedState, type DatabaseState } from './seed.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

let stateCache: DatabaseState | null = null;

export function getStore(): DatabaseState {
  if (stateCache) return stateCache;

  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      stateCache = JSON.parse(raw) as DatabaseState;
      return stateCache;
    } catch (err) {
      console.error('Failed to read existing db.json, reinitializing seed:', err);
    }
  }

  stateCache = createSeedState();
  saveStore(stateCache);
  return stateCache;
}

export function saveStore(next: DatabaseState): void {
  stateCache = next;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(next, null, 2), 'utf8');
}

export function uid(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}
