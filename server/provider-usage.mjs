// Only numeric usage and fixed operation names belong here. A bookkeeping failure must
// never turn an accepted send or a successful address lookup into a retry.
export async function reportProviderUsage(recordUsage, provider, operation, units, estimatedUsd = null, actualUsd) {
  if (!recordUsage) return;
  try {
    await recordUsage({ provider, operation, units, estimatedUsd, ...(actualUsd === undefined ? {} : { actualUsd }) });
  } catch {
    console.warn("[usage] Could not record", provider, operation);
  }
}
