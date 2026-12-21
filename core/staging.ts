/** A process-level storage preference. This does not authenticate the human. */
export function requirePrivateStaging(): void {
  if (process.env.KONTINUITY_ALLOW_PRIVATE_STAGING !== "1") {
    throw new Error("Private staging is disabled. Set KONTINUITY_ALLOW_PRIVATE_STAGING=1 only with permission to store unconfirmed content.");
  }
}
