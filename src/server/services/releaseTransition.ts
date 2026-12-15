import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const phases = ['mcp-rights', 'sandbox-start'] as const;
type Phase = (typeof phases)[number];

export class TransitionClosed extends Error {
  constructor() {
    super('Обслуживание подключений. Действие не начато. Повторите позже.');
  }
}

interface Lease {
  active: string;
  pending: number;
  uncertain: string;
  unknown: boolean;
}

interface Scope {
  attempt?: { gateway: boolean };
  leases: Partial<Record<Phase, Lease>>;
}

// A marker belongs to one admitted chain. Detached work must retain it before
// returning to the parent. An inherited async context alone is not admission.
export class ReleaseTransition {
  private seen = false;
  private identity?: string;
  private readonly context = new AsyncLocalStorage<Scope>();

  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async observe() {
    // A broken window must block scoped operations, not unrelated engine traffic.
    await this.installed().catch(() => undefined);
  }

  async installed() {
    let root;
    try {
      root = await lstat(this.root, { bigint: true });
    } catch (error) {
      if (!this.seen && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      this.seen = true;
      throw new TransitionClosed();
    }
    this.seen = true;
    try {
      const directories = phases.flatMap((phase) => {
        const dir = path.join(this.root, phase);
        return [dir, path.join(dir, 'active'), path.join(dir, 'uncertain')];
      });
      const stats = await Promise.all(directories.map((dir) => lstat(dir, { bigint: true })));
      const identity = [root, ...stats]
        .map((stat) => {
          if (!stat.isDirectory()) throw new TransitionClosed();
          return `${stat.dev}:${stat.ino}`;
        })
        .join('/');
      this.identity ??= identity;
      if (identity === this.identity) return true;
    } catch {
      // An incomplete window at startup cannot be identified safely on a later call.
      this.identity ??= 'invalid';
    }
    throw new TransitionClosed();
  }

  private async enter(phase: Phase): Promise<Lease | undefined> {
    const current = this.context.getStore()?.leases[phase];
    if (current && current.pending > 0) {
      current.pending++;
      return current;
    }
    if (!(await this.installed())) return;
    const id = randomUUID();
    const active = path.join(this.root, phase, 'active', id);
    const uncertain = path.join(this.root, phase, 'uncertain', id);
    let created = false;
    try {
      await writeFile(active, '', { flag: 'wx', mode: 0o600 });
      created = true;
      // Read our own phase last, after registration, even for a racing close.
      for (const name of [...phases.filter((p) => p !== phase), phase]) {
        const file = path.join(this.root, name, 'state');
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > 40) throw new TransitionClosed();
        const state = await readFile(file, 'utf8');
        if (
          !/^(?:open|closed) [a-f0-9]{32}\n$/.test(state) ||
          (name === phase && !state.startsWith('open '))
        ) {
          throw new TransitionClosed();
        }
      }
      await this.installed();
      return { active, pending: 1, uncertain, unknown: false };
    } catch {
      if (created)
        await this.installed()
          .then(() => unlink(active))
          .catch(() => console.error('Transition marker retained'));
      throw new TransitionClosed();
    }
  }

  private async leave(lease: Lease) {
    if (--lease.pending) return;
    try {
      await this.installed();
      // Separate systemd ReadWritePaths are distinct mounts (rename/link give EXDEV).
      // Publish the dispute first. A crash may retain both markers, never neither.
      if (lease.unknown) {
        await writeFile(lease.uncertain, '', { flag: 'wx', mode: 0o600 });
        await this.installed();
      }
      await unlink(lease.active);
    } catch {
      // Retain the marker on failure. Never turn a completed call into a retry.
      console.error('Transition marker needs operator verification');
    }
  }

  async run<T>(phase: Phase, work: () => Promise<T>): Promise<T> {
    const parent = this.context.getStore();
    const lease = await this.enter(phase).catch((error) => {
      if (phase === 'sandbox-start' && parent?.attempt) parent.attempt.gateway = true;
      throw error;
    });
    if (!lease) return work();
    if (phase === 'sandbox-start' && parent?.attempt) parent.attempt.gateway = true;
    try {
      return await this.context.run(
        { ...parent, leases: { ...parent?.leases, [phase]: lease } },
        work,
      );
    } catch (error) {
      if (phase === 'mcp-rights') lease.unknown = true;
      throw error;
    } finally {
      await this.leave(lease);
    }
  }

  inGateway() {
    return Boolean(this.context.getStore()?.leases['sandbox-start']?.pending);
  }

  uncertainWrite() {
    const lease = this.context.getStore()?.leases['mcp-rights'];
    if (lease?.pending) lease.unknown = true;
  }

  // Retain before handing the body to an independent reader (e.g. MCP SDK).
  holdGateway() {
    const lease = this.context.getStore()?.leases['sandbox-start'];
    if (!lease?.pending) return;
    lease.pending++;
    let finished = false;
    return async (known: boolean) => {
      if (finished) return;
      finished = true;
      if (!known) lease.unknown = true;
      await this.leave(lease);
    };
  }

  async attempt<T>(work: () => Promise<T>) {
    const attempt = { gateway: false };
    const result = await this.context.run(
      { attempt, leases: this.context.getStore()?.leases ?? {} },
      work,
    );
    return { gateway: attempt.gateway, result };
  }

  async optional<T>(phase: Phase, work: () => Promise<T>, closed: () => Promise<T>) {
    let admitted = false;
    try {
      return await this.run(phase, () => {
        admitted = true;
        return work();
      });
    } catch (error) {
      if (!admitted && error instanceof TransitionClosed) return closed();
      throw error;
    }
  }
}

// Next can bundle several copies of this module into a single process.
const registry = globalThis as typeof globalThis & { arckepTransition?: ReleaseTransition };
const root =
  process.env.NODE_ENV === 'test' ? path.join(tmpdir(), randomUUID()) : '/run/arckep/transition';
export const releaseTransition = (registry.arckepTransition ??= new ReleaseTransition(root));
