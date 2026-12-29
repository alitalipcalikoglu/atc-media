/**
 * Bytes promised to requests that are still running, per API key. The quota check reads what the
 * database already counts plus what is held here, and takes its own share in the same synchronous
 * step, so two concurrent uploads can never both fit into the last free bytes. Process-local, like
 * the one serving process per data directory it relies on.
 */
export class QuotaReservations {
  /** @type {Map<string, number>} */
  #held = new Map();

  /** @param {string} apiKeyId */
  held(apiKeyId) { return this.#held.get(apiKeyId) ?? 0; }

  /** Hold `bytes` until the returned function is called (more than once is harmless). @param {string} apiKeyId @param {number} bytes @returns {() => void} */
  take(apiKeyId, bytes) {
    this.#held.set(apiKeyId, this.held(apiKeyId) + bytes);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.held(apiKeyId) - bytes;
      if (left > 0) this.#held.set(apiKeyId, left); else this.#held.delete(apiKeyId);
    };
  }
}
