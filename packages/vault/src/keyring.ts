import { readFileSync, statSync } from 'node:fs';
import { EngineError } from '@otonom/shared';

export const KEY_BYTES = 32;

export interface MasterKey {
  version: number;
  key: Buffer;
}

/**
 * Holds master keys (KEKs) by version. The active version wraps new DEKs; older versions remain
 * available to unwrap existing records until they are re-wrapped (key rotation).
 */
export class Keyring {
  private readonly keys = new Map<number, Buffer>();
  public readonly activeVersion: number;

  constructor(keys: MasterKey[], activeVersion: number) {
    for (const k of keys) {
      if (k.key.length !== KEY_BYTES) throw new EngineError('VAULT_ERROR', `Master key v${k.version} must be ${KEY_BYTES} bytes`);
      if (!Number.isInteger(k.version) || k.version < 1) throw new EngineError('VAULT_ERROR', 'Master key version must be a positive integer');
      this.keys.set(k.version, Buffer.from(k.key));
    }
    if (!this.keys.has(activeVersion)) throw new EngineError('VAULT_ERROR', `Active master key version ${activeVersion} is not loaded`);
    this.activeVersion = activeVersion;
  }

  get(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key) throw new EngineError('VAULT_ERROR', `Master key version ${version} is not available`);
    return key;
  }

  versions(): number[] {
    return [...this.keys.keys()].sort((a, b) => a - b);
  }

  /** Best-effort zeroisation of key material on shutdown. */
  destroy(): void {
    for (const key of this.keys.values()) key.fill(0);
    this.keys.clear();
  }
}

function decodeKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  const buf = /^[0-9a-f]{64}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64');
  if (buf.length !== KEY_BYTES) throw new EngineError('VAULT_ERROR', `${label}: expected a 256-bit key (base64 or hex)`);
  return buf;
}

/** Refuses key files readable/writable by anyone except the owner (expects 0400). */
function assertKeyFilePermissions(path: string): void {
  if (process.platform === 'win32') return; // POSIX modes are not meaningful on NTFS; rely on ACLs.
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o377) !== 0) {
    throw new EngineError('VAULT_ERROR', `Master key file ${path} has insecure permissions ${mode.toString(8)}; expected 0400`);
  }
}

export interface KeyringEnv {
  VAULT_MASTER_KEY?: string | undefined;
  VAULT_MASTER_KEY_FILE?: string | undefined;
  VAULT_KEY_VERSION?: string | undefined;
  /** Retired keys for decryption only: "1:base64,2:base64". */
  VAULT_PREVIOUS_KEYS?: string | undefined;
}

/**
 * Loads the keyring from `VAULT_MASTER_KEY` (base64/hex) or a `0400` key file referenced by
 * `VAULT_MASTER_KEY_FILE`. Never logs key material.
 */
export function loadKeyringFromEnv(env: KeyringEnv = process.env): Keyring {
  const version = env.VAULT_KEY_VERSION ? Number.parseInt(env.VAULT_KEY_VERSION, 10) : 1;
  if (!Number.isInteger(version) || version < 1) throw new EngineError('VAULT_ERROR', 'VAULT_KEY_VERSION must be a positive integer');

  let active: Buffer;
  if (env.VAULT_MASTER_KEY_FILE) {
    assertKeyFilePermissions(env.VAULT_MASTER_KEY_FILE);
    active = decodeKey(readFileSync(env.VAULT_MASTER_KEY_FILE, 'utf8'), 'VAULT_MASTER_KEY_FILE');
  } else if (env.VAULT_MASTER_KEY) {
    active = decodeKey(env.VAULT_MASTER_KEY, 'VAULT_MASTER_KEY');
  } else {
    throw new EngineError('VAULT_ERROR', 'Neither VAULT_MASTER_KEY nor VAULT_MASTER_KEY_FILE is configured');
  }

  const keys: MasterKey[] = [{ version, key: active }];
  if (env.VAULT_PREVIOUS_KEYS) {
    for (const entry of env.VAULT_PREVIOUS_KEYS.split(',').map((s) => s.trim()).filter(Boolean)) {
      const idx = entry.indexOf(':');
      if (idx <= 0) throw new EngineError('VAULT_ERROR', 'VAULT_PREVIOUS_KEYS entries must be "<version>:<key>"');
      const v = Number.parseInt(entry.slice(0, idx), 10);
      if (v === version) throw new EngineError('VAULT_ERROR', 'VAULT_PREVIOUS_KEYS must not contain the active version');
      keys.push({ version: v, key: decodeKey(entry.slice(idx + 1), `VAULT_PREVIOUS_KEYS v${v}`) });
    }
  }
  const ring = new Keyring(keys, version);
  active.fill(0);
  return ring;
}
