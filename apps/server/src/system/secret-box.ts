import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The key is a file of its own, so a copy of the database alone gives no secret away. */
export const SECRET_KEY_FILE = 'secret.key';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Encrypts secrets that Beacon has to be able to read back (AES-256-GCM). It protects copies of the
 * database (sent for support, made before an upgrade), not against someone who can read the whole
 * data folder: that is what `protectDataDir` is for.
 */
export class SecretBox {
  readonly #path: string;
  #key: Buffer | undefined;

  constructor(dataDir: string) {
    this.#path = join(dataDir, SECRET_KEY_FILE);
  }

  /** `purpose` is bound to the result: it opens only with the same one. */
  seal(secret: string, purpose: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#load() ?? this.#create(), iv);
    cipher.setAAD(Buffer.from(purpose));
    const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  /** The secret, or `undefined` when the key is missing, unreadable or another one. */
  open(sealed: string, purpose: string): string | undefined {
    const bytes = Buffer.from(sealed, 'base64');
    if (bytes.length < IV_BYTES + TAG_BYTES) return undefined;
    try {
      const key = this.#load();
      if (!key) return undefined;
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const body = decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES));
      return Buffer.concat([body, decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }

  /** The saved key; `undefined` when there is none or it is damaged. Other errors are thrown. */
  #load(): Buffer | undefined {
    if (this.#key) return this.#key;
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const key = Buffer.from(text.trim(), 'base64');
    if (key.length !== KEY_BYTES) return undefined;
    return (this.#key = key);
  }

  #create(): Buffer {
    const key = randomBytes(KEY_BYTES);
    writeFileSync(`${this.#path}.tmp`, `${key.toString('base64')}\n`, { mode: 0o600, flush: true });
    renameSync(`${this.#path}.tmp`, this.#path);
    return (this.#key = key);
  }
}
