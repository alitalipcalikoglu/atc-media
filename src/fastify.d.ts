// Type-only augmentation for the `apiKeyId`/`apiKeyRole` request decorators set in api-key-auth.js. No runtime code.
import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyId: string;
    apiKeyRole: 'read' | 'write' | 'readwrite' | 'admin';
  }
  interface FastifyContextConfig {
    /** Opt in to Idempotency-Key replay (core Idempotency); never on routes answering with secrets. */
    idempotent?: boolean;
    audit?: import('@atc-web/atc-service-core/audit').AuditRouteConfig;
  }
}
