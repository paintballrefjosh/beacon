import { passwordSchema, pinSchema } from '@beacon/core';
import { hash, verify } from '@node-rs/argon2';

// The PIN/password rules live in `@beacon/core` (the `user.*` commands share them).
export {
  CREDENTIAL_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PIN_MIN_LENGTH,
  passwordSchema,
  pinSchema,
} from '@beacon/core';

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
