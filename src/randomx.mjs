import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { hex } from './protocol.mjs';

export class RandomX {
  constructor(binary = './build/elpha-randomx') {
    this.child = spawn(binary, { stdio: ['pipe', 'pipe', 'inherit'] });
    this.queue = [];
    this.active = null;
    this.failure = null;
    this.child.on('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.on('exit', () => this.fail(Error('RandomX verifier stopped')));
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      const pending = this.active;
      if (!pending || this.failure) return;
      clearTimeout(pending.timer);
      this.active = null;
      if (hex('0x' + line, 32)) pending.resolve('0x' + line);
      else pending.reject(Error('RandomX verifier rejected the request'));
      this.send();
    });
  }

  hash(seed, blob) {
    if (!hex(seed, 32) || !Buffer.isBuffer(blob) || blob.length !== 76)
      return Promise.reject(Error('Invalid RandomX input'));
    if (this.failure) return Promise.reject(this.failure);
    if (this.queue.length >= 8) return Promise.reject(Error('RandomX verifier is busy'));
    return new Promise((resolve, reject) => {
      this.queue.push({ input: `${seed.slice(2)} ${blob.toString('hex')}\n`, resolve, reject });
      this.send();
    });
  }

  send() {
    if (this.active || this.failure || this.queue.length === 0) return;
    this.active = this.queue.shift();
    this.active.timer = setTimeout(() => this.fail(Error('RandomX verification timed out')), 12_000);
    this.child.stdin.write(this.active.input);
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(error);
      this.active = null;
    }
    for (const pending of this.queue.splice(0)) pending.reject(error);
    this.child.kill();
  }

  close() {
    this.fail(Error('RandomX verifier closed'));
  }
}
