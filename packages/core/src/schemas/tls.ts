import { z } from 'zod';

/** The state of HTTPS (`GET /tls`). The setting itself is `network.https`. */
export const tlsStatusSchema = z.object({
  /** HTTPS is being served right now. */
  active: z.boolean(),
  /** With a certificate of the user's own (`BEACON_TLS_CERT`) instead of Beacon's. */
  ownCertificate: z.boolean(),
  /** SHA-256 fingerprint of Beacon's authority (`GET /tls/ca.crt`), to check before trusting it. */
  fingerprint: z.string().nullable(),
  /** Why HTTPS is off although it was asked for. */
  error: z.string().nullable(),
});
export type TlsStatus = z.infer<typeof tlsStatusSchema>;
