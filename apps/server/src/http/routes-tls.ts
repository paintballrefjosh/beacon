import { BeaconError, tlsStatusSchema } from '@beacon/core';
import type { FastifyInstance } from 'fastify';
import { needsHttps } from '../tls/shared-port.js';
import type { RouteDeps } from './deps.js';
import { API_PREFIX, defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** Downloading the certificate is possible before it is trusted, over HTTP too. */
const CA_PATH = '/tls/ca.crt';

/** HTTPS: its state, and the certificate to install on phones and other computers. */
export function tlsRoutes(deps: RouteDeps): RouteDef[] {
  const { https } = deps.services;
  return [
    defineRoute({
      method: 'GET',
      path: '/tls',
      summary: 'HTTPS state',
      description:
        'Whether HTTPS is being served and the fingerprint of the certificate other devices can ' +
        'trust. Turn it on with the `network.https` setting (applied on restart).',
      tags: ['System'],
      auth: { permission: 'show.view' },
      response: tlsStatusSchema,
      handler: () => https.status(),
    }),
    defineRoute({
      method: 'GET',
      path: CA_PATH,
      summary: "Download Beacon's certificate",
      description:
        "The certificate (PEM) of this Beacon's own authority. A device that installs and trusts " +
        'it opens Beacon over HTTPS without a warning. It is only valid for private network ' +
        'addresses and local names. 404 when HTTPS is off or uses a certificate of your own.',
      tags: ['System'],
      auth: 'public',
      responses: { 404: 'There is no such certificate' },
      handler: ({ reply }) => {
        const pem = https.authorityPem();
        if (!pem) throw BeaconError.notFound('HTTPS is off or uses a certificate of your own');
        return reply
          .status(200)
          .header('content-disposition', 'attachment; filename="beacon.crt"')
          .type('application/x-x509-ca-cert')
          .send(pem);
      },
    }),
  ];
}

/** While HTTPS is on, send everyone but this computer itself to it. */
export function registerHttpsOnly(app: FastifyInstance): void {
  app.addHook('onRequest', (request, reply, done) => {
    const path = request.url.split('?')[0] ?? '';
    if (!needsHttps(request.raw.socket) || path === `${API_PREFIX}${CA_PATH}`) {
      done();
      return;
    }
    const page =
      (request.method === 'GET' || request.method === 'HEAD') &&
      request.headers.upgrade === undefined &&
      !path.startsWith('/api/v1/') &&
      !path.startsWith('/mcp');
    if (page && /^[\w.:[\]-]+$/.test(request.host)) {
      void reply
        .header('cache-control', 'no-store')
        .redirect(`https://${request.host}${request.url}`, 307);
      return;
    }
    // Not redirected: the client should learn that it just sent its credentials in the clear.
    done(BeaconError.forbidden('This Beacon uses HTTPS. Use an https:// address.'));
  });
}
