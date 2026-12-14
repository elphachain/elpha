import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import solc from 'solc';

const content = await readFile('contracts/Elpha.sol', 'utf8');
const input = {
  language: 'Solidity', sources: {
    'Elpha.sol': { content },
    'HelperCommittee.sol': { content: await readFile('contracts/HelperCommittee.sol', 'utf8') },
  },
  settings: {
    optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', viaIR: true,
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'storageLayout'] } },
  },
};
const output = JSON.parse(solc.compile(JSON.stringify(input), {
  import(file) {
    const path = 'node_modules/' + file;
    return file.startsWith('@openzeppelin/contracts/') && existsSync(path)
      ? { contents: readFileSync(path, 'utf8') } : { error: 'Missing dependency: ' + file };
  },
}));
for (const error of output.errors ?? []) console.error(error.formattedMessage);
if (output.errors?.some(({ severity }) => severity === 'error')) process.exit(1);
const { abi, evm, storageLayout } = output.contracts['Elpha.sol'].Elpha;
await mkdir('build', { recursive: true });
await writeFile('build/Elpha.json', JSON.stringify({ abi, bytecode: '0x' + evm.bytecode.object, storageLayout }, null, 2));
console.log(`Compiled Elpha (${evm.deployedBytecode.object.length / 2} bytes of deployed code).`);
