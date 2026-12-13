import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { MediaError } from '../domain/errors.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */

/**
 * Bearer API-key authentication for Fastify. Thin wrapper over service-core's `ApiKeyAuth` with the
 * platform role scheme (`read|write|readwrite|admin`, core `ApiKeyAuth.ROLES`): `decorate` attaches
 * `request.apiKeyId` and `request.apiKeyRole`, and `identify()` keeps returning the id string it
 * always returned (not the whole key object core itself would return).
 */
export class ApiKeyAuth {
  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys, {
      decorate: (request, key) => { request.apiKeyId = key.id; request.apiKeyRole = /** @type {ApiKey} */ (key).role; },
    });
  }

  /**
   * Route-level role guard, registered as `preValidation` so a key without the role gets 403 before
   * the body is validated. Core `GRANTS`: `read` for listing and metadata, `write` for uploads and
   * changes, `admin` for the quarantine and every key's files.
   * @param {'read'|'write'|'admin'} need
   */
  static require(need) {
    return CoreApiKeyAuth.require(need, {
      roleOf: (request) => request.apiKeyRole,
      makeError: (n) => new MediaError('FORBIDDEN', `this API key has no ${n} access`),
    });
  }

  /** Fastify `onRequest` hook. */
  get hook() {
    return this.core.hook;
  }

  /**
   * @param {string} secret Presented secret.
   * @returns {string|undefined} Matching key id.
   */
  identify(secret) {
    return this.core.identify(secret)?.id;
  }
}
