import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { EngineError } from '@otonom/shared';
import { KEY_BYTES, type Keyring } from './keyring.js';

const ALGO = 'aes-256-gcm';
export const IV_BYTES = 12; // 96-bit IV, as recommended for GCM
export const TAG_BYTES = 16;

/** Exactly the columns persisted in `encrypted_credentials`. Plaintext and raw DEKs are never stored. */
export interface EncryptedRecord {
  ciphertext: Buffer;
  /** iv(12) || auth_tag(16) || encrypted DEK(32), encrypted under the master key. */
  wrapped_dek: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  key_version: number;
}

function gcmEncrypt(key: Buffer, iv: Buffer, plaintext: Buffer, aad: Buffer): { ct: Buffer; tag: Buffer } {
  const cipher = createCipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ct, tag: cipher.getAuthTag() };
}

function gcmDecrypt(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer): Buffer {
  const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function wrapAad(context: string, keyVersion: number): Buffer {
  return Buffer.from(`otonom.vault.kek.v${keyVersion}|${context}`, 'utf8');
}

function dataAad(context: string): Buffer {
  return Buffer.from(`otonom.vault.data|${context}`, 'utf8');
}

/**
 * Envelope encryption: a fresh random 256-bit DEK and 96-bit IV per record, data sealed with
 * AES-256-GCM under the DEK, DEK sealed with AES-256-GCM under the master key. `context` (e.g.
 * the credential id/name) is bound as AAD so ciphertexts cannot be swapped between rows.
 */
export function sealEnvelope(keyring: Keyring, plaintext: Buffer, context: string): EncryptedRecord {
  const dek = randomBytes(KEY_BYTES);
  try {
    const iv = randomBytes(IV_BYTES);
    const { ct, tag } = gcmEncrypt(dek, iv, plaintext, dataAad(context));
    const keyVersion = keyring.activeVersion;
    const wrapIv = randomBytes(IV_BYTES);
    const wrapped = gcmEncrypt(keyring.get(keyVersion), wrapIv, dek, wrapAad(context, keyVersion));
    return {
      ciphertext: ct,
      wrapped_dek: Buffer.concat([wrapIv, wrapped.tag, wrapped.ct]),
      iv,
      auth_tag: tag,
      key_version: keyVersion,
    };
  } finally {
    dek.fill(0);
  }
}

function unwrapDek(keyring: Keyring, record: Pick<EncryptedRecord, 'wrapped_dek' | 'key_version'>, context: string): Buffer {
  const w = record.wrapped_dek;
  if (w.length !== IV_BYTES + TAG_BYTES + KEY_BYTES) throw new EngineError('VAULT_ERROR', 'Malformed wrapped DEK');
  try {
    return gcmDecrypt(
      keyring.get(record.key_version),
      w.subarray(0, IV_BYTES),
      w.subarray(IV_BYTES + TAG_BYTES),
      w.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
      wrapAad(context, record.key_version),
    );
  } catch (err) {
    if (err instanceof EngineError) throw err;
    throw new EngineError('VAULT_ERROR', 'DEK unwrap failed (wrong master key or tampered record)');
  }
}

export function openEnvelope(keyring: Keyring, record: EncryptedRecord, context: string): Buffer {
  if (record.iv.length !== IV_BYTES || record.auth_tag.length !== TAG_BYTES) throw new EngineError('VAULT_ERROR', 'Malformed IV or auth tag');
  const dek = unwrapDek(keyring, record, context);
  try {
    return gcmDecrypt(dek, record.iv, record.ciphertext, record.auth_tag, dataAad(context));
  } catch {
    throw new EngineError('VAULT_ERROR', 'Credential decryption failed (tampered ciphertext or wrong context)');
  } finally {
    dek.fill(0);
  }
}

/** Re-wraps a record's DEK under the active master key without touching the ciphertext. */
export function rewrapEnvelope(keyring: Keyring, record: EncryptedRecord, context: string): EncryptedRecord {
  if (record.key_version === keyring.activeVersion) return record;
  const dek = unwrapDek(keyring, record, context);
  try {
    const wrapIv = randomBytes(IV_BYTES);
    const wrapped = gcmEncrypt(keyring.get(keyring.activeVersion), wrapIv, dek, wrapAad(context, keyring.activeVersion));
    return { ...record, wrapped_dek: Buffer.concat([wrapIv, wrapped.tag, wrapped.ct]), key_version: keyring.activeVersion };
  } finally {
    dek.fill(0);
  }
}
