import { BeaconError } from '@beacon/core';
import { UploadError } from '../api/upload.js';
import type { T } from '../i18n/index.js';
import { errorMessage } from './errors.js';
import type { FileProblem } from './scene.js';

/** What a failed room model or MVR upload means, in plain language. */
export function uploadErrorMessage(t: T, error: unknown, what: 'model' | 'mvr'): string {
  const ns = what === 'model' ? 'scene.upload' : 'mvr.upload';
  if (error instanceof UploadError) {
    switch (error.kind) {
      case 'network':
        return t(`${ns}.network`);
      case 'tooLarge':
        return t(`${ns}.tooLarge`);
      case 'aborted':
        return t(`${ns}.cancelled`);
      case 'server': {
        const cause = error.error;
        if (cause && BeaconError.is(cause) && cause.code === 'VALIDATION') {
          if (/external|uri|refer/i.test(cause.message) && what === 'model') {
            return t('scene.upload.external');
          }
          return t(`${ns}.rejected`, { reason: cause.message });
        }
        return errorMessage(t, cause);
      }
    }
  }
  return errorMessage(t, error);
}

/** A file refused before it is sent. */
export function fileProblemMessage(t: T, problem: FileProblem, what: 'model' | 'mvr'): string {
  return t(`${what === 'model' ? 'scene.upload' : 'mvr.upload'}.${problem}`);
}
