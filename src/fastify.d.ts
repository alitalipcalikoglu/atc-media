// Type-only augmentation for the `apiKeyId`/`apiKeyRole`/`allOwners`/`endUserId` request decorators set in api-key-auth.js. No runtime code.
import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyId: string;
    apiKeyRole: 'read' | 'write' | 'readwrite' | 'admin';
    allOwners: boolean;
    /** The user a key with the `enduser` flag acts for; null for every other key. */
    endUserId: string | null;
  }
  interface FastifyContextConfig {
    /** Opt in to Idempotency-Key replay (core Idempotency); never on routes answering with secrets. */
    idempotent?: boolean;
    audit?: import('@atc-web/atc-service-core/audit').AuditRouteConfig;
    /** Request headers a browser may send to this route, required on every route in a scope of `Cors.routes`. */
    browserHeaders?: string[];
  }
}
