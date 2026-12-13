import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { isIP } from 'node:net';

// Node can read X.509 certificates but not make them. Beacon needs just two kinds (its own
// authority, and the server certificate that authority signs), so the DER is written here; the
// signing itself is Node's.

// ---- DER -------------------------------------------------------------------------------------

function der(tag: number, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const length: number[] = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) length.unshift(n % 256);
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length, ...length]), body]);
}

const sequence = (...items: Uint8Array[]): Buffer => der(0x30, ...items);
const set = (...items: Uint8Array[]): Buffer => der(0x31, ...items);
const octets = (bytes: Uint8Array): Buffer => der(0x04, bytes);
const utf8 = (text: string): Buffer => der(0x0c, Buffer.from(text, 'utf8'));
const TRUE = der(0x01, Buffer.from([0xff]));
/** A bit string; `unused` is the number of unused bits in the last byte. */
const bits = (bytes: Uint8Array, unused = 0): Buffer => der(0x03, Buffer.from([unused]), bytes);
/** A non-negative INTEGER from big-endian bytes. */
const integer = (bytes: Uint8Array): Buffer =>
  der(0x02, (bytes[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
/** An element with a context-specific tag: `[n]`. */
const tagged = (n: number, constructed: boolean, ...content: Uint8Array[]): Buffer =>
  der(0x80 | (constructed ? 0x20 : 0) | n, ...content);

function oid(text: string): Buffer {
  const [a = 0, b = 0, ...rest] = text.split('.').map(Number);
  const bytes = [a * 40 + b];
  for (const part of rest) {
    const groups = [part % 128];
    for (let n = Math.floor(part / 128); n > 0; n = Math.floor(n / 128)) {
      groups.unshift((n % 128) | 0x80);
    }
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

/** UTCTime until 2049, GeneralizedTime after (RFC 5280 §4.1.2.5). */
function time(date: Date): Buffer {
  const digits = date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return date.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(`${digits.slice(2)}Z`))
    : der(0x18, Buffer.from(`${digits}Z`));
}

// ---- X.509 -----------------------------------------------------------------------------------

const ECDSA_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));

const commonName = (name: string): Buffer =>
  sequence(set(sequence(oid('2.5.4.3'), utf8(name.slice(0, 64)))));

const extension = (id: string, critical: boolean, value: Uint8Array): Buffer =>
  sequence(oid(id), ...(critical ? [TRUE] : []), octets(value));

/** The key identifier of RFC 5280 §4.2.1.2 (1): SHA-1 of the public key bits. */
function keyId(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // The uncompressed point of a P-256 key is the last 65 bytes of its SubjectPublicKeyInfo.
  return createHash('sha1').update(spki.subarray(-65)).digest();
}

const pem = (certificate: Buffer): string =>
  `-----BEGIN CERTIFICATE-----\n${(certificate.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`;

function certificate(options: {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signingKey: KeyObject;
  from: Date;
  to: Date;
  extensions: Buffer[];
}): string {
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40; // positive, and no leading zero bytes
  const body = sequence(
    tagged(0, true, integer(Buffer.from([2]))), // v3
    integer(serial),
    ECDSA_SHA256,
    commonName(options.issuer),
    sequence(time(options.from), time(options.to)),
    commonName(options.subject),
    options.publicKey.export({ type: 'spki', format: 'der' }),
    tagged(3, true, sequence(...options.extensions)),
  );
  return pem(sequence(body, ECDSA_SHA256, bits(sign('sha256', body, options.signingKey))));
}

/** The bytes of an IP address (4 or 16). */
export function ipBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number));
  const [head = '', tail] = address.split('::');
  const words = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((word) => Number.parseInt(word, 16));
  const start = words(head);
  const end = tail === undefined ? [] : words(tail);
  const all = [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end];
  return Buffer.from(all.flatMap((word) => [word >> 8, word & 0xff]));
}

function maskBytes(length: number, prefix: number): Buffer {
  const mask = Buffer.alloc(length);
  for (let i = 0; i < prefix; i++) mask[i >> 3] = (mask[i >> 3] ?? 0) | (0x80 >> (i & 7));
  return mask;
}

/**
 * The only names and addresses Beacon's authority may vouch for: this computer and private
 * networks. A device that trusts it gains no trust in anything on the internet, even if the
 * authority's key were stolen.
 */
const ALLOWED_DOMAINS = ['localhost', 'local', 'lan', 'home', 'internal', 'home.arpa'];
const ALLOWED_NETWORKS: readonly (readonly [string, number])[] = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
];

/** Can Beacon's own authority vouch for this name or address? */
export function isCovered(name: string): boolean {
  if (isIP(name) === 0) {
    const lower = name.toLowerCase();
    return ALLOWED_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
  }
  const address = ipBytes(name);
  return ALLOWED_NETWORKS.some(([network, prefix]) => {
    const base = ipBytes(network);
    const mask = maskBytes(base.length, prefix);
    return (
      base.length === address.length &&
      mask.every((bits, i) => ((address[i] ?? 0) & bits) === (base[i] ?? 0))
    );
  });
}

export interface KeyAndCertificate {
  key: KeyObject;
  /** PEM. */
  cert: string;
}

const newKeys = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const DAY_MS = 24 * 60 * 60 * 1000;

/** Beacon's own authority: what people install on their phones to trust this Beacon. */
export function createAuthority(name: string, now: number): KeyAndCertificate {
  const { publicKey, privateKey } = newKeys();
  const permitted = [
    ...ALLOWED_DOMAINS.map((domain) => sequence(tagged(2, false, Buffer.from(domain)))),
    ...ALLOWED_NETWORKS.map(([network, prefix]) => {
      const base = ipBytes(network);
      return sequence(tagged(7, false, base, maskBytes(base.length, prefix)));
    }),
  ];
  const cert = certificate({
    subject: name,
    issuer: name,
    publicKey,
    signingKey: privateKey,
    from: new Date(now - DAY_MS),
    to: new Date(now + 3650 * DAY_MS),
    extensions: [
      extension('2.5.29.19', true, sequence(TRUE, integer(Buffer.from([0])))), // CA, no sub-CAs
      extension('2.5.29.15', true, bits(Buffer.from([0x06]), 1)), // keyCertSign, cRLSign
      extension('2.5.29.14', false, octets(keyId(publicKey))),
      extension('2.5.29.30', true, sequence(tagged(0, true, ...permitted))),
    ],
  });
  return { key: privateKey, cert };
}

/** Phones refuse server certificates that are valid for more than 825 days. */
const SERVER_DAYS = 397;

/** A server certificate for `names` (DNS names and IP addresses). */
export function createServerCertificate(
  authority: { key: KeyObject; publicKey: KeyObject; name: string },
  names: readonly string[],
  now: number,
): KeyAndCertificate {
  const { publicKey, privateKey } = newKeys();
  const san = names.map((name) =>
    isIP(name) === 0 ? tagged(2, false, Buffer.from(name)) : tagged(7, false, ipBytes(name)),
  );
  const cert = certificate({
    subject: 'Beacon',
    issuer: authority.name,
    publicKey,
    signingKey: authority.key,
    from: new Date(now - DAY_MS),
    to: new Date(now + SERVER_DAYS * DAY_MS),
    extensions: [
      extension('2.5.29.19', true, sequence()), // not a CA
      extension('2.5.29.15', true, bits(Buffer.from([0x80]), 7)), // digitalSignature
      extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
      extension('2.5.29.14', false, octets(keyId(publicKey))),
      extension('2.5.29.35', false, sequence(tagged(0, false, keyId(authority.publicKey)))),
      extension('2.5.29.17', false, sequence(...san)),
    ],
  });
  return { key: privateKey, cert };
}
