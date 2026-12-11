import { EngineError, newId, sha256Hex } from '@otonom/shared';
import type { Queryable } from './db.js';

/**
 * Uploaded files (PDFs, images) referenced from trigger payloads as `dosya://<uuid>/<name>`.
 * Only the reference travels through payloads, queues and run records; nodes load the bytes here.
 */

export const FILE_MAX_BYTES = 25 * 1024 * 1024;
export const FILE_REF_PREFIX = 'dosya://';
const FILE_REF_RE = /^dosya:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/.*)?$/i;

export type UploadMime = 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface StoredFile {
  id: string;
  name: string;
  mime: UploadMime;
  size_bytes: number;
  sha256: string;
  expires_at: Date;
}

export interface FileStore {
  get(id: string): Promise<(StoredFile & { content: Buffer }) | null>;
}

/** The file id of a `dosya://…` reference, or null when the value is not one. */
export function parseFileRef(value: string): string | null {
  const m = FILE_REF_RE.exec(value.trim());
  return m ? (m[1] as string).toLowerCase() : null;
}

export function fileRef(id: string, name: string): string {
  return `${FILE_REF_PREFIX}${id}/${encodeURIComponent(name)}`;
}

/** Detects the accepted upload types from their first bytes (the declared name/type is not trusted). */
export function sniffUpload(bytes: Buffer): UploadMime | null {
  if (bytes.subarray(0, 1_024).includes('%PDF-')) return 'application/pdf';
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** File names are shown in the UI and kept in references: strip paths and control characters. */
export function cleanFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f<>"|?*]/g, '').trim().slice(0, 200);
  return clean || 'dosya';
}

const COLS = 'id, name, mime, size_bytes, sha256, expires_at';

export class PgFileStore implements FileStore {
  constructor(private readonly q: Queryable) {}

  async put(input: { name: string; content: Buffer; createdBy: string; retentionDays: number }): Promise<StoredFile> {
    if (input.content.length === 0) throw new EngineError('VALIDATION_FAILED', 'The file is empty', { details: { status: 400 } });
    if (input.content.length > FILE_MAX_BYTES) {
      throw new EngineError('VALIDATION_FAILED', `The file is larger than ${FILE_MAX_BYTES / 1024 / 1024} MB`, { details: { status: 413 } });
    }
    const mime = sniffUpload(input.content);
    if (!mime) throw new EngineError('VALIDATION_FAILED', 'Only PDF, PNG, JPEG, GIF and WebP files can be uploaded', { details: { status: 415 } });
    const { rows } = await this.q.query<StoredFile>(
      `INSERT INTO uploaded_files (id, name, mime, size_bytes, sha256, content, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8)) RETURNING ${COLS}`,
      [newId(), cleanFileName(input.name), mime, input.content.length, sha256Hex(input.content), input.content, input.createdBy, input.retentionDays],
    );
    return rows[0] as StoredFile;
  }

  async get(id: string): Promise<(StoredFile & { content: Buffer }) | null> {
    const { rows } = await this.q.query<StoredFile & { content: Buffer }>(`SELECT ${COLS}, content FROM uploaded_files WHERE id = $1 AND expires_at > now()`, [id]);
    return rows[0] ?? null;
  }

  async purgeExpired(): Promise<number> {
    const res = await this.q.query('DELETE FROM uploaded_files WHERE expires_at <= now()');
    return res.rowCount ?? 0;
  }
}
