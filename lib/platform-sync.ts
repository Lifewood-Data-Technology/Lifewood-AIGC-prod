/** A token acknowledges the platform snapshot read after observing that token. */
export async function confirmPlatformToken(token: string, confirmed: {current:string}, refresh: () => Promise<unknown>, current: () => boolean) {
  if (!token || token === confirmed.current) return;
  await refresh();
  if (current()) confirmed.current = token;
}
