import { hash, verify } from '@node-rs/argon2';
import { z } from 'zod';

/** PINs are short by nature (volunteers type them on a tablet), so only a floor is enforced. */
export const PIN_MIN_LENGTH = 4;
export const PASSWORD_MIN_LENGTH = 8;

export const pinSchema = z.string().min(PIN_MIN_LENGTH).max(64);
export const passwordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(256);

/** A new credential: exactly one of `pin` or `password`. */
export const newCredentialShape = {
  pin: pinSchema.optional(),
  password: passwordSchema.optional(),
};

export interface NewCredential {
  kind: 'pin' | 'password';
  secret: string;
}

/** Pick the single credential out of `{ pin?, password? }`; `undefined` if none or both given. */
export function pickCredential(input: {
  pin?: string | undefined;
  password?: string | undefined;
}): NewCredential | undefined {
  if ((input.pin === undefined) === (input.password === undefined)) return undefined;
  return input.pin !== undefined
    ? { kind: 'pin', secret: input.pin }
    : { kind: 'password', secret: input.password as string };
}

/** Refinement shared by every body that carries a new credential. */
export function exactlyOneCredential(input: {
  pin?: string | undefined;
  password?: string | undefined;
}): boolean {
  return pickCredential(input) !== undefined;
}

export const CREDENTIAL_MESSAGE = 'provide exactly one of "pin" or "password"';

export function hashSecret(secret: string): Promise<string> {
  // @node-rs/argon2 defaults to argon2id (m=19 MiB, t=2, p=1: the OWASP minimum profile).
  return hash(secret);
}

export async function verifySecret(storedHash: string, secret: string): Promise<boolean> {
  try {
    return await verify(storedHash, secret);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/** Verify against a throwaway hash so unknown users cost the same as wrong passwords. */
export async function burnVerification(secret: string): Promise<void> {
  dummyHash ??= hashSecret('beacon-dummy-credential');
  await verifySecret(await dummyHash, secret);
}
