/** @typedef {import('../types.js').OwnerRef} OwnerRef */

/**
 * Who a file, a ticket or a quarantined upload belongs to: an API key and, for a key that acts for
 * end users, one of its users. Two owners are the same only when both parts are, so a key's own
 * files and each of its users' files never mix.
 */
export class Owner {
  /**
   * What an end-user id may look like: ids of atc-auth and of common identity providers. No space
   * and no comma, because Node joins a repeated header with ", ".
   */
  static END_USER_PATTERN = '^[A-Za-z0-9._:@|-]{1,128}$';
  static #endUser = new RegExp(Owner.END_USER_PATTERN);

  /** @param {unknown} value */
  static isEndUserId(value) {
    return typeof value === 'string' && Owner.#endUser.test(value);
  }

  /** The owner of a stored row. @param {{ api_key_id: string, end_user_id: string|null }} row @returns {OwnerRef} */
  static of(row) {
    return { apiKeyId: row.api_key_id, endUserId: row.end_user_id };
  }

  /**
   * Whether a stored row is inside a caller's scope; `undefined` is an admin key's scope, everything.
   * @param {{ api_key_id: string, end_user_id: string|null }} row
   * @param {OwnerRef|undefined} scope
   */
  static owns(row, scope) {
    return scope === undefined || (row.api_key_id === scope.apiKeyId && row.end_user_id === (scope.endUserId ?? null));
  }

  /** One string per owner, for in-memory maps (neither part can hold a line break). @param {OwnerRef} o */
  static key(o) {
    return `${o.apiKeyId}\n${o.endUserId ?? ''}`;
  }
}
