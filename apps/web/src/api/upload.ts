import type { BeaconClient } from '@beacon/client';
import { BeaconError, mvrUploadSchema, storedModelSchema, venueSceneSchema } from '@beacon/core';
import type { MvrUpload, SceneUnit, StoredModel, VenueScene } from '@beacon/core';
import { z } from 'zod';

/** Why an upload did not complete. `server` carries the server's own error. */
export class UploadError extends Error {
  readonly kind: 'network' | 'tooLarge' | 'aborted' | 'server';
  readonly error: BeaconError | undefined;
  constructor(kind: UploadError['kind'], error?: BeaconError) {
    super(error?.message ?? kind);
    this.name = 'UploadError';
    this.kind = kind;
    this.error = error;
  }
}

export interface UploadProgress {
  loaded: number;
  total: number;
}

interface UploadRequest<S extends z.ZodType> {
  client: BeaconClient;
  path: string;
  query?: Record<string, string | undefined>;
  body: Blob;
  contentType: string;
  schema: S;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: UploadProgress) => void) | undefined;
}

const errorEnvelope = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/**
 * POST a file with upload progress (`fetch` cannot report it). Same URL, credentials and error
 * mapping as the typed client; the request has no timeout because large files take a while.
 */
export function uploadWithProgress<S extends z.ZodType>(
  request: UploadRequest<S>,
): Promise<z.infer<S>> {
  const { client, path, body, contentType, schema, signal, onProgress } = request;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) search.set(key, value);
  }
  const url = `${client.baseUrl}/api/v1${path}${search.size > 0 ? `?${search.toString()}` : ''}`;
  return new Promise<z.infer<S>>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadError('aborted'));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('content-type', contentType);
    xhr.setRequestHeader('accept', 'application/json');
    if (client.token) xhr.setRequestHeader('authorization', `Bearer ${client.token}`);
    xhr.withCredentials = true;
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => signal?.removeEventListener('abort', onAbort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.({ loaded: event.loaded, total: event.total });
    };
    xhr.onerror = () => {
      done();
      reject(new UploadError('network'));
    };
    xhr.onabort = () => {
      done();
      reject(new UploadError('aborted'));
    };
    xhr.onload = () => {
      done();
      let parsedBody: unknown;
      try {
        parsedBody = xhr.responseText ? (JSON.parse(xhr.responseText) as unknown) : undefined;
      } catch {
        parsedBody = undefined;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 413) {
          reject(new UploadError('tooLarge'));
          return;
        }
        const envelope = errorEnvelope.safeParse(parsedBody);
        reject(
          new UploadError(
            'server',
            envelope.success
              ? new BeaconError(envelope.data.error.code as never, envelope.data.error.message)
              : BeaconError.internal(`Upload failed (HTTP ${xhr.status})`),
          ),
        );
        return;
      }
      const parsed = schema.safeParse(parsedBody);
      if (parsed.success) resolve(parsed.data);
      else reject(new UploadError('server', BeaconError.internal('Unexpected server response')));
    };
    xhr.send(body);
  });
}

const modelUploadSchema = z.object({ scene: venueSceneSchema, model: storedModelSchema });

/** Upload a room model (`.glb` or `.gltf`); the first upload takes `units` and `upAxis`. */
export function uploadRoomModelFile(
  client: BeaconClient,
  file: File,
  options: {
    units?: SceneUnit | undefined;
    upAxis?: 'y' | 'z' | undefined;
    signal?: AbortSignal | undefined;
    onProgress?: ((progress: UploadProgress) => void) | undefined;
  } = {},
): Promise<{ scene: VenueScene; model: StoredModel }> {
  return uploadWithProgress({
    client,
    path: '/venue/scene/model',
    query: { name: file.name, units: options.units, upAxis: options.upAxis },
    body: file,
    contentType: /\.gltf$/i.test(file.name) ? 'model/gltf+json' : 'model/gltf-binary',
    schema: modelUploadSchema,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}

/** Upload an MVR file for import; returns the upload id and the preview with default options. */
export function uploadMvrFile(
  client: BeaconClient,
  file: File,
  options: {
    signal?: AbortSignal | undefined;
    onProgress?: ((progress: UploadProgress) => void) | undefined;
  } = {},
): Promise<MvrUpload> {
  return uploadWithProgress({
    client,
    path: '/venue/import/mvr',
    query: { name: file.name },
    body: file,
    contentType: 'application/x-mvr',
    schema: mvrUploadSchema,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}
