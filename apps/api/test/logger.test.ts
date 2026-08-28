import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/lib/logger.js';

const githubToken = 'gho_16C7e42F292c6912E7710c838347Ae178B4a';

function captureLogs(): { sink: PassThrough; read: () => string } {
  const sink = new PassThrough();
  let output = '';
  sink.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  return { sink, read: () => output };
}

describe('logger', () => {
  it('redacts secret-looking fields and token-shaped values', async () => {
    const { sink, read } = captureLogs();
    const log = createLogger('debug', sink);

    log.info({ accessToken: githubToken, provider: 'github' }, 'connection established');
    log.error({ err: new Error(`bad credentials for ${githubToken}`) }, 'provider call failed');
    log.warn(`raw message carrying ${githubToken}`);

    await new Promise((resolve) => setImmediate(resolve));
    const output = read();

    expect(output).not.toContain(githubToken);
    expect(output).toContain('[redacted]');
    expect(output).toContain('github');
  });
});
