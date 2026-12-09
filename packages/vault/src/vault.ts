import { EngineError, type JsonValue } from '@otonom/shared';
import { openEnvelope, rewrapEnvelope, sealEnvelope, type EncryptedRecord } from './envelope-crypto.js';
import type { Keyring } from './keyring.js';

export interface StoredCredential extends EncryptedRecord {
  id: string;
  name: string;
  type: string;
}

/** Storage port implemented by the orchestrator's PostgreSQL repository. */
export interface CredentialStore {
  insert(record: StoredCredential & { created_by: string }): Promise<void>;
  update(record: StoredCredential): Promise<void>;
  findByName(name: string): Promise<StoredCredential | null>;
  listAll(): Promise<StoredCredential[]>;
}

const NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Credential Vault façade: encrypts on write, decrypts only on explicit resolution. */
export class CredentialVault {
  constructor(
    private readonly keyring: Keyring,
    private readonly store: CredentialStore,
  ) {}

  static assertName(name: string): void {
    if (!NAME_RE.test(name)) throw new EngineError('VALIDATION_FAILED', 'Credential name must match [A-Za-z0-9_.:-]{1,128}');
  }

  private static context(name: string): string {
    return `credential:${name}`;
  }

  async put(params: { id: string; name: string; type: string; value: JsonValue; actor: string }): Promise<void> {
    CredentialVault.assertName(params.name);
    const plaintext = Buffer.from(JSON.stringify(params.value), 'utf8');
    try {
      const sealed = sealEnvelope(this.keyring, plaintext, CredentialVault.context(params.name));
      const existing = await this.store.findByName(params.name);
      if (existing) {
        await this.store.update({ ...sealed, id: existing.id, name: params.name, type: params.type });
      } else {
        await this.store.insert({ ...sealed, id: params.id, name: params.name, type: params.type, created_by: params.actor });
      }
    } finally {
      plaintext.fill(0);
    }
  }

  /** Decrypts a credential. Callers must only invoke this at an authorised injection point. */
  async resolve(name: string): Promise<JsonValue> {
    CredentialVault.assertName(name);
    const record = await this.store.findByName(name);
    if (!record) throw new EngineError('SECRET_NOT_FOUND', `Secret "${name}" does not exist`);
    const plaintext = openEnvelope(this.keyring, record, CredentialVault.context(record.name));
    try {
      return JSON.parse(plaintext.toString('utf8')) as JsonValue;
    } finally {
      plaintext.fill(0);
    }
  }

  /** Re-wraps every DEK under the active master key version. Returns the number of updated rows. */
  async rotate(): Promise<number> {
    let updated = 0;
    for (const record of await this.store.listAll()) {
      if (record.key_version === this.keyring.activeVersion) continue;
      const rewrapped = rewrapEnvelope(this.keyring, record, CredentialVault.context(record.name));
      await this.store.update({ ...record, ...rewrapped });
      updated += 1;
    }
    return updated;
  }
}
