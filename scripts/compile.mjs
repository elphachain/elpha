import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import solc from 'solc';

const sourceFiles = (await readdir('contracts')).filter((file) => file.endsWith('.sol'));
const sources = Object.fromEntries(await Promise.all(sourceFiles.map(async (file) => [file, {
  content: await readFile(`contracts/${file}`, 'utf8'),
}])));
const fields = ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'storageLayout'];

function compile(names, runs) {
  const outputSelection = Object.fromEntries(names.map((name) => [`${name}.sol`, { [name]: fields }]));
  const input = { language: 'Solidity', sources, settings: {
    optimizer: { enabled: true, runs }, evmVersion: 'cancun', viaIR: true, outputSelection,
  } };
  const output = JSON.parse(solc.compile(JSON.stringify(input), {
    import(file) {
      const path = 'node_modules/' + file;
      return file.startsWith('@openzeppelin/contracts/') && existsSync(path)
        ? { contents: readFileSync(path, 'utf8') } : { error: 'Missing dependency: ' + file };
    },
  }));
  for (const error of output.errors ?? []) console.error(error.formattedMessage);
  if (output.errors?.some(({ severity }) => severity === 'error')) process.exit(1);
  return names.map((name) => [name, output.contracts[`${name}.sol`][name]]);
}

await mkdir('build', { recursive: true });
const artifacts = [...compile(['Elpha', 'CartesiRandomXVerifier'], 200), ...compile(['OptimisticElpha'], 1)];
for (const [name, { abi, evm, storageLayout }] of artifacts) {
  const size = evm.deployedBytecode.object.length / 2;
  if (size > 24_576) throw Error(`${name} exceeds the EVM deployed bytecode limit`);
  await writeFile(`build/${name}.json`, JSON.stringify({ abi, bytecode: '0x' + evm.bytecode.object, storageLayout }, null, 2));
  console.log(`Compiled ${name} (${size} bytes of deployed code).`);
}
