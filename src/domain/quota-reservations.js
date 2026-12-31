import { Owner } from './owner.js';

/** @typedef {import('../types.js').OwnerRef} OwnerRef */

/**
 * Bytes promised to requests that are still running, per owner ({@link Owner.key}). The quota check reads what the
 * database already counts plus what is held here, and takes its own share in the same synchronous
 * step, so two concurrent uploads can never both fit into the last free bytes. Process-local, like
 * the one serving process per data directory it relies on.
 */
export class QuotaReservations {
  /** @type {Map<string, number>} */
  #held = new Map();

  /** @param {OwnerRef} owner */
  held(owner) { return this.#held.get(Owner.key(owner)) ?? 0; }

  /** Hold `bytes` until the returned function is called (more than once is harmless). @param {OwnerRef} owner @param {number} bytes @returns {() => void} */
  take(owner, bytes) {
    const key = Owner.key(owner);
    this.#held.set(key, this.held(owner) + bytes);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.held(owner) - bytes;
      if (left > 0) this.#held.set(key, left); else this.#held.delete(key);
    };
  }

  /** The bytes held for all owners together. */
  get total() { let sum = 0; for (const n of this.#held.values()) sum += n; return sum; }
}
