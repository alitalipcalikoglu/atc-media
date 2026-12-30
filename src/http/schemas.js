import { Ids } from '@atc-web/atc-service-core/ids';
import { Owner } from '../domain/owner.js';
import { Tags } from '../domain/tags.js';
/** JSON Schemas for the HTTP surface. */
export class Schemas {
  static fileId = { type: 'string', pattern: Ids.pattern('fil') };
  static tag = { type: 'string', minLength: 1, maxLength: Tags.MAX_LENGTH, pattern: Tags.PATTERN };
  static tags = { type: 'array', maxItems: Tags.MAX, items: Schemas.tag };
  /** Comma separated tags on an upload query: up to 20 x 40 characters plus commas. */
  static tagsCsv = { type: 'string', minLength: 1, maxLength: (Tags.MAX_LENGTH + 1) * Tags.MAX };
  static sha256 = { type: 'string', pattern: '^[0-9a-f]{64}$' };
  static mime = { type: 'string', pattern: '^[a-z]+/[a-z0-9.+-]+$', maxLength: 100 };
  static visibility = { type: 'string', enum: ['public', 'private'] };
  static name = { type: 'string', minLength: 1, maxLength: 255 };
  static mimeList = { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: { type: 'string', pattern: '^[a-z]+/[a-z0-9.+-]+$' } };

  static keyId = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' };
  static endUserId = { type: 'string', pattern: Owner.END_USER_PATTERN };

  static idParams = { type: 'object', properties: { id: Schemas.fileId }, required: ['id'] };
  static idVariantParams = { type: 'object', properties: { id: Schemas.fileId, variant: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' } }, required: ['id', 'variant'] };
  static tokenParams = { type: 'object', properties: { token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } }, required: ['token'] };
  static chunkParams = { type: 'object', properties: { token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' }, index: { type: 'string', pattern: '^(0|[1-9][0-9]{0,4})$' } }, required: ['token', 'index'] };

  static uploadQuery = {
    type: 'object', additionalProperties: false,
    properties: { visibility: Schemas.visibility, name: Schemas.name, tags: Schemas.tagsCsv },
  };
  static ticketUploadQuery = { type: 'object', additionalProperties: false, properties: { name: Schemas.name } };
  static downloadQuery = {
    type: 'object', additionalProperties: false,
    properties: { exp: { type: 'string', pattern: '^\\d{1,12}$' }, sig: { type: 'string', maxLength: 64 }, download: { type: 'string', enum: ['1'] } },
  };
  static listQuery = {
    type: 'object', additionalProperties: false,
    properties: {
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: { type: 'string', maxLength: 512 }, owner: Schemas.keyId, endUser: Schemas.endUserId, unassigned: { type: 'string', enum: ['true', 'false'] }, deleted: { type: 'string', enum: ['true', 'false'] },
      q: { type: 'string', minLength: 1, maxLength: 120 }, mime: Schemas.mime, sha256: Schemas.sha256, tag: Schemas.tag,
    },
  };
  static deleteQuery = { type: 'object', additionalProperties: false, properties: { permanent: { type: 'string', enum: ['true', 'false'] } } };
  static quarantineParams = { type: 'object', properties: { id: { type: 'string', pattern: Ids.pattern('qua') } }, required: ['id'] };
  static quarantineQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: { type: 'string', maxLength: 512 } } };
  static deadQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: { type: 'string', maxLength: 512 } } };
  /** Exactly one of `seqs` and `all: true`. */
  static requeue = {
    type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1,
    properties: { seqs: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: { type: 'integer', minimum: 1 } }, all: { type: 'boolean', const: true } },
  };
  static signQuery = { type: 'object', additionalProperties: false, properties: { ttl: { type: 'string', pattern: '^[1-9]\\d{0,6}$' } } };

  static ticketBody = {
    type: 'object', additionalProperties: false,
    properties: {
      visibility: Schemas.visibility,
      maxBytes: { type: 'integer', minimum: 1 },
      allowedTypes: Schemas.mimeList,
      name: Schemas.name,
      tags: Schemas.tags,
      totalBytes: { type: 'integer', minimum: 1 },
      chunkSize: { type: 'integer', minimum: 1 },
    },
  };
  /** `endUser` is required and may be null, so leaving it out by mistake never takes a file from its user. */
  static ownerBody = {
    type: 'object', additionalProperties: false, required: ['endUser'],
    properties: { owner: Schemas.keyId, endUser: { anyOf: [Schemas.endUserId, { type: 'null' }] } },
  };
  static patchBody = {
    type: 'object', additionalProperties: false, minProperties: 1,
    properties: { visibility: Schemas.visibility, name: Schemas.name, tags: Schemas.tags },
  };
}
