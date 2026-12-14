import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HDNodeWallet } from 'ethers';
import { rpcProvider } from '../src/protocol.mjs';

const mnemonic = 'test test test test test test test test test test test junk';
export const chainId = 31337;

export async function startLocalChain() {
  const platform = process.platform === 'win32' ? 'win32' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const suffix = platform === 'win32' ? '.exe' : '';
  const bundled = fileURLToPath(new URL(`../node_modules/@foundry-rs/anvil-${platform}-${arch}/bin/anvil${suffix}`, import.meta.url));
  const command = process.env.ANVIL_BIN || (existsSync(bundled) ? bundled : 'anvil');
  const native = spawn(command, ['--host', '127.0.0.1', '--port', '0', '--chain-id', String(chainId),
    '--hardfork', 'cancun', '--mnemonic', mnemonic], { stdio: ['ignore', 'pipe', 'pipe'] });
  const complete = new Promise((done) => { native.once('close', done); });
  const close = async () => { native.kill(); await complete; };
  let url;
  try {
    url = await new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(Error('Anvil did not start')), 10_000);
      native.once('error', (error) => { clearTimeout(timer); reject(error); });
      native.once('exit', (status) => { clearTimeout(timer); reject(Error(`Anvil stopped (${status})`)); });
      let output = '';
      native.stdout.setEncoding('utf8');
      native.stdout.on('data', (data) => {
        output = (output + data).slice(-8192);
        const match = output.match(/Listening on 127\.0\.0\.1:(\d+)/);
        if (match && Number(match[1]) > 0) {
          clearTimeout(timer);
          ready('http://127.0.0.1:' + match[1]);
        }
      });
      native.stderr.resume();
    });
  } catch (error) { await close(); throw error; }
  const provider = rpcProvider(url);
  const accounts = Array.from({ length: 10 }, (_, index) =>
    HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/0/${index}`).connect(provider));
  return { url, provider, accounts, async close() { provider.destroy(); await close(); } };
}
