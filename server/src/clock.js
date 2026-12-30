// High-resolution monotonic epoch clock so server NTP timestamps never jump backwards.
const BOOT_EPOCH_MS = Date.now();
const BOOT_HR_NS = process.hrtime.bigint();

export function serverNowMs() {
  const elapsedNs = process.hrtime.bigint() - BOOT_HR_NS;
  return BOOT_EPOCH_MS + Number(elapsedNs) / 1e6;
}
