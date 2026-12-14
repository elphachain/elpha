import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import solc from 'solc-cartesi';

const root = fileURLToPath(new URL('../', import.meta.url));
execFileSync('git', ['submodule', 'update', '--init', '--checkout', '--', 'vendor/CartesiStep'], { cwd: root, stdio: 'inherit' });
const content = readFileSync(new URL('../verifier/CartesiStep.sol', import.meta.url), 'utf8');
const input = { language: 'Solidity', sources: { 'CartesiStep.sol': { content } }, settings: {
  optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', viaIR: true,
  outputSelection: { 'CartesiStep.sol': { CartesiStep: ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
} };
const output = JSON.parse(solc.compile(JSON.stringify(input), { import(file) {
  if (!/^step\/src\/[\w/]+\.sol$/.test(file)) return { error: `Unexpected import ${file}` };
  try { return { contents: readFileSync(`${root}vendor/CartesiStep/${file.slice(5)}`, 'utf8') }; }
  catch { return { error: `Missing Cartesi source ${file}` }; }
} }));
for (const error of output.errors ?? []) console.error(error.formattedMessage);
if (output.errors?.some(({ severity }) => severity === 'error')) process.exit(1);
const { abi, evm } = output.contracts['CartesiStep.sol'].CartesiStep;
const build = new URL('../build/', import.meta.url);
await mkdir(build, { recursive: true });
await writeFile(new URL('CartesiStep.json', build), JSON.stringify({
  abi, bytecode: `0x${evm.bytecode.object}`, runtimeBytecode: `0x${evm.deployedBytecode.object}`,
}, null, 2));
console.log(`Compiled CartesiStep (${evm.deployedBytecode.object.length / 2} bytes of deployed code).`);
