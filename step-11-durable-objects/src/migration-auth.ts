export async function isMigrationAuthorized(
  request: Request,
  expectedSecret: string | undefined,
): Promise<boolean> {
  if (!expectedSecret) return false;
  const suppliedSecret = request.headers.get("x-migration-secret");
  if (!suppliedSecret) return false;

  const [expectedDigest, suppliedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(expectedSecret)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(suppliedSecret)),
  ]);
  const expectedBytes = new Uint8Array(expectedDigest);
  const suppliedBytes = new Uint8Array(suppliedDigest);
  let difference = 0;
  for (let index = 0; index < expectedBytes.length; index += 1) {
    difference |= expectedBytes[index]! ^ suppliedBytes[index]!;
  }
  return difference === 0;
}
