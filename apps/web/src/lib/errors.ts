import { BeaconError } from '@beacon/core';
import { isNetworkError } from '@beacon/client';
import type { T } from '../i18n/index.js';

/** A message for an error that is safe to show to the user. */
export function errorMessage(t: T, error: unknown): string {
  if (isNetworkError(error)) return t('errors.network');
  if (BeaconError.is(error)) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return t('errors.unauthorized');
      case 'FORBIDDEN':
        return error.message || t('errors.forbidden');
      case 'SHOW_LOCKED':
        return t('errors.showLocked');
      case 'RATE_LIMITED': {
        const seconds = error.details?.['retryAfterSec'];
        return typeof seconds === 'number'
          ? t('errors.rateLimitedIn', { seconds: Math.ceil(seconds) })
          : t('errors.rateLimited');
      }
      case 'INTERNAL':
        return t('errors.internal');
      default:
        return error.message;
    }
  }
  return t('errors.unknown');
}
