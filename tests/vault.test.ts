import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialVault, Keyring, loadKeyringFromEnv, openEnvelope, rewrapEnvelope, sealEnvelope, type CredentialStore, type StoredCredential } from '@otonom/vault';

class MemoryStore implements CredentialStore {
  rows = new Map<string, StoredCredential>();
  async insert(r: StoredCredential): Promise<void> {
    this.rows.set(r.name, { ...r });
  }
  async update(r: StoredCredential): Promise<void> {
    this.rows.set(r.name, { ...r });
  }
  async findByName(name: string): Promise<StoredCredential | null> {
    return this.rows.get(name) ?? null;
  }
  async listAll(): Promise<StoredCredential[]> {
    return [...this.rows.values()];
  }
}

describe('vault: envelope encryption', () => {
  const ring = new Keyring([{ version: 1, key: randomBytes(32) }], 1);

  it('round-trips and uses a unique DEK + IV per record', () => {
    const a = sealEnvelope(ring, Buffer.from('hello'), 'credential:a');
    const b = sealEnvelope(ring, Buffer.from('hello'), 'credential:a');
    expect(a.iv).toHaveLength(12);
    expect(a.auth_tag).toHaveLength(16);
    expect(a.wrapped_dek).toHaveLength(60);
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(a.wrapped_dek.equals(b.wrapped_dek)).toBe(false);
    expect(openEnvelope(ring, a, 'credential:a').toString()).toBe('hello');
  });

  it('detects tampering and context swaps', () => {
    const rec = sealEnvelope(ring, Buffer.from('secret'), 'credential:a');
    const tampered = { ...rec, ciphertext: Buffer.from(rec.ciphertext) };
    tampered.ciphertext[0] = (tampered.ciphertext[0] ?? 0) ^ 0xff;
    expect(() => openEnvelope(ring, tampered, 'credential:a')).toThrow(/decryption failed|tampered/);
    expect(() => openEnvelope(ring, rec, 'credential:b')).toThrow();
  });

  it('rotates by re-wrapping DEKs only', () => {
    const k1 = randomBytes(32);
    const old = new Keyring([{ version: 1, key: k1 }], 1);
    const rec = sealEnvelope(old, Buffer.from('rotate-me'), 'ctx');
    const next = new Keyring([{ version: 1, key: k1 }, { version: 2, key: randomBytes(32) }], 2);
    const rewrapped = rewrapEnvelope(next, rec, 'ctx');
    expect(rewrapped.key_version).toBe(2);
    expect(rewrapped.ciphertext.equals(rec.ciphertext)).toBe(true);
    expect(openEnvelope(next, rewrapped, 'ctx').toString()).toBe('rotate-me');
  });

  it('loads keys from env and rejects bad keys', () => {
    const key = randomBytes(32).toString('base64');
    expect(loadKeyringFromEnv({ VAULT_MASTER_KEY: key }).activeVersion).toBe(1);
    expect(() => loadKeyringFromEnv({ VAULT_MASTER_KEY: 'short' })).toThrow(/256-bit/);
    expect(() => loadKeyringFromEnv({})).toThrow(/VAULT_MASTER_KEY/);
  });

  it('stores only ciphertext columns through the vault façade', async () => {
    const store = new MemoryStore();
    const vault = new CredentialVault(ring, store);
    await vault.put({ id: '1', name: 'github_token', type: 'token', value: { token: 'ghp_abcdefghijklmnopqrstuvwxyz' }, actor: 'test' });
    const row = store.rows.get('github_token');
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain('ghp_');
    expect(await vault.resolve('github_token')).toEqual({ token: 'ghp_abcdefghijklmnopqrstuvwxyz' });
    await expect(vault.resolve('missing')).rejects.toThrow(/does not exist/);
  });
});
