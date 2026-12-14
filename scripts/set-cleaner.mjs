import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { getAddress, ZeroAddress } from 'ethers';

const file = new URL('../.env', import.meta.url);
const next = new URL(`../.env.cleaner-${randomBytes(8).toString('hex')}.tmp`, import.meta.url);
let tempCreated = false;
try {
  if (process.argv.length !== 3) throw Error('Use npm run set-cleaner -- PUBLIC_BSC_ADDRESS');
  let address;
  try { address = getAddress(process.argv[2]); }
  catch { throw Error('Enter a valid public BSC wallet address'); }
  if (address === ZeroAddress) throw Error('Choose a nonzero cleaner wallet');
  const existing = await lstat(file).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && !existing.isFile()) throw Error('The project .env must be a regular file');
  const source = await readFile(existing ? file : new URL('../.env.example', import.meta.url), 'utf8');
  const key = /^[ \t]*(?:export[ \t]+)?ELP_CLEANER_ADDRESS[ \t]*=.*$/gm;
  const matches = [...source.matchAll(key)];
  if (matches.length > 1) throw Error('Keep one ELP_CLEANER_ADDRESS entry in .env');
  const line = `ELP_CLEANER_ADDRESS=${address}`;
  const updated = matches.length ? source.replace(key, line) : source.trimEnd() + '\n' + line + '\n';
  const handle = await open(next, 'wx', 0o600);
  tempCreated = true;
  try { await handle.writeFile(updated); await handle.sync(); }
  finally { await handle.close(); }
  const current = await readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current !== (existing ? source : null)) throw Error('The .env file changed during setup. Run this command again.');
  await rename(next, file);
  tempCreated = false;
  console.log(line);
  console.log('Saved in TOKEN-PROJECT/.env for the next Elpha deployment.');
} catch (error) {
  console.error('Cleaner address setup stopped:', error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally { if (tempCreated) await unlink(next); }
