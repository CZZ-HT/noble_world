import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
if (existsSync('.env')) throw new Error('.env already exists; refusing to overwrite credentials');
mkdirSync('data', { recursive: true, mode: 0o700 });
writeFileSync('.env', `HOST=127.0.0.1\nPORT=4317\nTOWN_DB=./data/town.sqlite\nMAYOR_TOKEN=${randomBytes(32).toString('base64url')}\nFREE_STAY_HOURS=\n`, { mode: 0o600, flag: 'wx' });
console.log('Local configuration created in .env (0600). Credential is not printed.');
