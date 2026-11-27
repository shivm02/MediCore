import argon2 from 'argon2';
export const hashPassword = (pw: string) => argon2.hash(pw, { type: argon2.argon2id });
export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try { return await argon2.verify(hash, pw); } catch { return false; }
}
// Used when the email is unknown, so response time doesn't reveal which emails exist.
let dummy: Promise<string> | undefined;
export const dummyHash = () => (dummy ??= hashPassword('not-a-real-password'));
