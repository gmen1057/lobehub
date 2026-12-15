import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { onTestFinished, vi } from 'vitest';

import * as transition from '../releaseTransition';

export async function releaseFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'release-test-'));
  const gate = new transition.ReleaseTransition(root);
  const spy = vi.spyOn(transition, 'releaseTransition', 'get').mockReturnValue(gate);
  onTestFinished(() => {
    spy.mockRestore();
  });
  const sandbox = 'sandbox-start';
  const rights = 'mcp-rights';
  const set = async (phase: string, state: string) => {
    const file = path.join(root, phase, 'state');
    await writeFile(file + '.new', state + ' ' + randomUUID().replaceAll('-', '') + '\n');
    await rename(file + '.new', file);
  };
  for (const phase of [sandbox, rights]) {
    for (const dir of ['active', 'uncertain'])
      await mkdir(path.join(root, phase, dir), { recursive: true });
    await set(phase, 'open');
  }
  return {
    active: (phase = sandbox) => readdir(path.join(root, phase, 'active')),
    close: (phase = sandbox) => set(phase, 'closed'),
    gate,
    open: (phase = sandbox) => set(phase, 'open'),
    root,
    uncertain: (phase = sandbox) => readdir(path.join(root, phase, 'uncertain')),
  };
}
