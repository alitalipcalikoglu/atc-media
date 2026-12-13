import { MediaError } from './errors.js';

/**
 * File tags: free-form labels a caller attaches to its files (`invoice`, `2026-q1`, `hero`) and
 * filters by (`GET /v1/files?tag=`). Stored as given after trimming; compared exactly. At most
 * {@link Tags.MAX} per file, each 1..{@link Tags.MAX_LENGTH} characters, no commas (the upload query
 * carries them comma separated), no control characters.
 */
export class Tags {
  static MAX = 20;
  static MAX_LENGTH = 40;
  /** One tag; the same expression is the JSON Schema `pattern` in `Schemas.tag`. */
  static PATTERN = '^[^\\s,\\p{C}][^,\\p{C}]{0,39}$';
  static RE = new RegExp(Tags.PATTERN, 'u');

  /**
   * Trim, drop duplicates, validate. Throws `INVALID_ARGUMENT` on a bad tag or too many.
   * @param {readonly string[]|undefined|null} raw
   * @returns {string[]}
   */
  static normalize(raw) {
    if (!raw) return [];
    const out = [...new Set(raw.map((t) => t.trim()).filter(Boolean))];
    if (out.length > Tags.MAX) throw new MediaError('INVALID_ARGUMENT', `at most ${Tags.MAX} tags per file`);
    for (const t of out) if (!Tags.RE.test(t)) throw new MediaError('INVALID_ARGUMENT', `tag "${t.slice(0, 50)}" must be 1..${Tags.MAX_LENGTH} characters without commas or control characters`);
    return out.sort();
  }

  /** Comma separated query form (`?tags=a,b`). @param {string|undefined} csv */
  static fromCsv(csv) {
    return csv === undefined ? undefined : Tags.normalize(csv.split(','));
  }
}
