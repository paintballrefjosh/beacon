import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createAuthority, createServerCertificate, isCovered } from './certificates.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A server certificate is replaced this long before it ends. */
const RENEW_MS = 30 * DAY_MS;
/** Addresses of earlier networks stay on the certificate, up to this many names. */
const MAX_NAMES = 64;

export interface TlsServiceOptions {
  dataDir: string;
  /** This computer's addresses on its networks. */
  addresses: () => string[];
  /** Files of a certificate of your own (`BEACON_TLS_CERT`, `BEACON_TLS_KEY`), instead. */
  own?: { cert: string; key: string } | undefined;
  hostname?: string;
  now?: () => number;
}

export interface TlsMaterial {
  key: string;
  cert: string;
}

/**
 * The certificate Beacon serves HTTPS with (SPEC §9.1). Without one of your own, Beacon makes its
 * own authority once per data directory (`tls/ca.*`) and signs a server certificate for this
 * computer's names and private addresses with it. Devices that install the authority's
 * certificate see no warning, also after an address changes.
 */
export class TlsService {
  readonly #options: TlsServiceOptions;
  readonly #dir: string;
  readonly #now: () => number;
  #material: TlsMaterial | undefined;
  #authority: { cert: X509Certificate; key: KeyObject } | undefined;

  constructor(options: TlsServiceOptions) {
    this.#options = options;
    this.#dir = join(options.dataDir, 'tls');
    this.#now = options.now ?? Date.now;
  }

  /** Are we serving a certificate the user brought along? */
  get own(): boolean {
    return this.#options.own !== undefined;
  }

  /**
   * Load or make what HTTPS needs. Returns the new key and certificate when they changed (the
   * first time, after an address change, or close to the end), else `undefined`.
   */
  refresh(): TlsMaterial | undefined {
    const next = this.#options.own ? this.#readOwn(this.#options.own) : this.#make();
    if (next.cert === this.#material?.cert && next.key === this.#material.key) return undefined;
    this.#material = next;
    return next;
  }

  /** Beacon's authority, for people to install (PEM), or `null` with a certificate of your own. */
  authority(): { pem: string; fingerprint: string } | null {
    if (!this.#authority) return null;
    const { cert } = this.#authority;
    return { pem: cert.toString(), fingerprint: cert.fingerprint256 };
  }

  #readOwn(own: { cert: string; key: string }): TlsMaterial {
    const material = { cert: readFileSync(own.cert, 'utf8'), key: readFileSync(own.key, 'utf8') };
    if (!new X509Certificate(material.cert).checkPrivateKey(createPrivateKey(material.key))) {
      throw new Error('the key in BEACON_TLS_KEY does not belong to the certificate');
    }
    return material;
  }

  #make(): TlsMaterial {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const now = this.#now();
    const authority = (this.#authority ??= this.#loadAuthority(now));
    const host = (this.#options.hostname ?? hostname()).toLowerCase();
    const wanted = [
      'localhost',
      '127.0.0.1',
      '::1',
      ...(/^[a-z0-9.-]+$/.test(host) ? [host, host.includes('.') ? '' : `${host}.local`] : []),
      ...this.#options.addresses(),
    ].filter((name) => name !== '' && isCovered(name));

    const saved = this.#read('server');
    const covered = saved ? namesOf(saved.cert) : [];
    if (
      saved?.cert.verify(authority.cert.publicKey) &&
      Date.parse(saved.cert.validTo) - now > RENEW_MS &&
      Date.parse(saved.cert.validFrom) <= now &&
      wanted.every((name) => covered.includes(canonical(name)))
    ) {
      return { key: saved.keyPem, cert: saved.cert.toString() };
    }
    const names = [...new Set([...wanted.map(canonical), ...covered])].slice(0, MAX_NAMES);
    const made = createServerCertificate(
      {
        key: authority.key,
        publicKey: authority.cert.publicKey,
        name: authority.cert.subject.replace(/^CN=/, ''),
      },
      names,
      now,
    );
    return this.#write('server', made.key, made.cert);
  }

  #loadAuthority(now: number): { cert: X509Certificate; key: KeyObject } {
    const saved = this.#read('ca');
    if (saved?.cert.ca && Date.parse(saved.cert.validTo) - now > RENEW_MS) {
      return { cert: saved.cert, key: saved.key };
    }
    // The random part tells the certificates of several Beacons apart on a phone.
    const host = (this.#options.hostname ?? hostname()).replace(/[^\w.-]/g, '').slice(0, 40);
    const made = createAuthority(`Beacon ${host} ${randomBytes(3).toString('hex')}`, now);
    this.#write('ca', made.key, made.cert);
    return { cert: new X509Certificate(made.cert), key: made.key };
  }

  /** A saved pair, or `undefined` when there is none or it is damaged. */
  #read(
    name: 'ca' | 'server',
  ): { cert: X509Certificate; key: KeyObject; keyPem: string } | undefined {
    try {
      const cert = new X509Certificate(readFileSync(join(this.#dir, `${name}.crt`)));
      const keyPem = readFileSync(join(this.#dir, `${name}.key`), 'utf8');
      const key = createPrivateKey(keyPem);
      return cert.checkPrivateKey(key) ? { cert, key, keyPem } : undefined;
    } catch {
      return undefined;
    }
  }

  #write(name: 'ca' | 'server', key: KeyObject, cert: string): TlsMaterial {
    const keyPem = key.export({ type: 'pkcs8', format: 'pem' }).toString();
    for (const [file, content] of [
      [`${name}.key`, keyPem],
      [`${name}.crt`, cert],
    ] as const) {
      const path = join(this.#dir, file);
      writeFileSync(`${path}.tmp`, content, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    }
    return { key: keyPem, cert };
  }
}

/** One spelling per IPv6 address. */
const canonical = (name: string): string =>
  isIP(name) === 6 ? new URL(`http://[${name}]`).hostname.slice(1, -1) : name;

function namesOf(cert: X509Certificate): string[] {
  return (cert.subjectAltName ?? '')
    .split(', ')
    .map((entry) => entry.replace(/^(DNS|IP Address):/, ''))
    .map((name) => canonical(name));
}
