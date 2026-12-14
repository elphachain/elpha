import { getAddress, getBytes, keccak256, ZeroAddress } from 'ethers';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sizes = [0, 2, 3, 5, 6, 7, 9, 10, 11];
const marker = Buffer.concat([Buffer.from([53]), Buffer.from('ELPHA-DAEMON')]);
const aliasLength = 95;

function base58(data) {
  let result = '';
  for (let offset = 0; offset < data.length; offset += 8) {
    const group = data.subarray(offset, offset + 8);
    let value = BigInt('0x' + group.toString('hex'));
    let digits = '';
    while (value) {
      digits = alphabet[Number(value % 58n)] + digits;
      value /= 58n;
    }
    result += digits.padStart(sizes[group.length], '1');
  }
  return result;
}

function unbase58(alias) {
  const chunks = [];
  for (let offset = 0; offset < alias.length; offset += 11) {
    const group = alias.slice(offset, offset + 11);
    const width = sizes.indexOf(group.length);
    let value = 0n;
    for (const digit of group) {
      const index = alphabet.indexOf(digit);
      if (index < 0) throw Error('Invalid Elpha daemon label');
      value = value * 58n + BigInt(index);
    }
    if (width < 1 || value >= (1n << BigInt(8 * width))) throw Error('Invalid Elpha daemon label');
    chunks.push(Buffer.from(value.toString(16).padStart(2 * width, '0'), 'hex'));
  }
  return Buffer.concat(chunks);
}

export function miningAlias(address) {
  const wallet = getAddress(address);
  if (wallet === ZeroAddress) throw Error('Use a nonzero BSC payout address');
  const spend = Buffer.concat([marker, Buffer.from(getBytes(wallet))]);
  // A testnet-format username for clients that validate CryptoNote addresses.
  const body = Buffer.concat([spend, Buffer.from(getBytes(keccak256(spend)))]);
  const checksum = Buffer.from(getBytes(keccak256(body))).subarray(0, 4);
  return base58(Buffer.concat([body, checksum]));
}

export function miningAddress(login) {
  if (typeof login !== 'string' || login.length > 160) throw Error('Enter a BSC payout address');
  const [account] = login.split(/[./+]/, 1);
  if (/^0x[0-9a-f]{40}$/i.test(account)) {
    const address = getAddress(account);
    if (address !== ZeroAddress) return address;
  } else if (account.length === aliasLength) {
    const decoded = unbase58(account);
    if (decoded.length === 69 && decoded.subarray(0, marker.length).equals(marker)) {
      const wallet = getAddress('0x' + decoded.subarray(marker.length, marker.length + 20).toString('hex'));
      if (wallet !== ZeroAddress && miningAlias(wallet) === account) return wallet;
    }
  }
  throw Error('Enter a nonzero BSC payout address or its Elpha daemon label');
}
