import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { MediaError } from '../domain/errors.js';
import { Owner } from '../domain/owner.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/**
 * Bearer API-key authentication for Fastify: service-core's `ApiKeyAuth` with the platform role
 * scheme (`read|write|readwrite|admin`) plus the end user behind the request. A key with the
 * `enduser` flag is shared by every user of an application (the gateway's key), so it never says
 * whose files are meant: such a request must name its user in `X-User-Id`, which the gateway asserts.
 *
 * The user is settled in the same step as the key, so no route that authenticates can skip it.
 */
export class ApiKeyAuth {
  /** Flag in the 4th field of a `MEDIA_API_KEYS` entry. */
  static END_USER_FLAG = 'enduser';

  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys, { decorate: (request, key) => ApiKeyAuth.#identify(request, /** @type {ApiKey} */ (key)) });
  }

  /** Whether a key acts for end users. @param {Pick<ApiKey, 'scopes'>} key */
  static actsForEndUsers(key) {
    return key.scopes?.includes(ApiKeyAuth.END_USER_FLAG) ?? false;
  }

  /** @param {FastifyRequest} request @param {ApiKey} key */
  static #identify(request, key) {
    const endUserId = ApiKeyAuth.#endUser(request, key);
    request.apiKeyId = key.id;
    request.apiKeyRole = key.role;
    request.allOwners = key.role === 'admin' || key.allOwners === true;
    request.endUserId = endUserId;
  }

  /**
   * The end user a request acts for. A key without the flag may not name one: ignoring the header
   * would hide that a gateway key lacks the flag, and every user would share that key's files.
   * @param {FastifyRequest} request
   * @param {ApiKey} key
   * @returns {string|null}
   */
  static #endUser(request, key) {
    // The raw list, because `headers` shows a repeated header as one joined value.
    const raw = request.raw.rawHeaders;
    const values = raw.filter((_v, i) => i % 2 === 1 && raw[i - 1].toLowerCase() === 'x-user-id');
    if (!ApiKeyAuth.actsForEndUsers(key)) {
      if (values.length) throw new MediaError('END_USER_NOT_ALLOWED', `this API key does not act for end users and may not send X-User-Id; a key that does needs the "${ApiKeyAuth.END_USER_FLAG}" flag`);
      return null;
    }
    if (values.length === 0) throw new MediaError('END_USER_REQUIRED', 'this API key acts for end users: X-User-Id is required');
    if (values.length > 1 || !Owner.isEndUserId(values[0])) throw new MediaError('END_USER_INVALID', 'X-User-Id must be sent once, as 1..128 letters, digits or . _ : @ | -');
    return values[0];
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
   * `onRequest` hook for routes with a credential of their own (upload tickets): a configured key
   * that comes along, as it does through the gateway, is identified under the same rules as
   * everywhere else; no key, or an unknown one, leaves the request without an owner.
   * @param {FastifyRequest} request
   */
  optional = async (request) => {
    const header = request.headers.authorization ?? '';
    const key = header.startsWith('Bearer ') ? this.core.identify(header.slice(7).trim()) : undefined;
    if (key) ApiKeyAuth.#identify(request, /** @type {ApiKey} */ (key));
  };
}
