/**
 * Minimal CORS for browser-facing routes (ticket uploads, downloads). Origins come from
 * configuration; `*` allows any origin without credentials.
 *
 * What a preflight allows is not a list kept by hand: every route a browser may call is registered in
 * a scope passed through {@link routes}, its methods are taken from the route itself and its request
 * headers from `config.browserHeaders`. A route without that declaration fails the start, and
 * {@link header}, the only way handlers read a request header, throws on one that is not declared.
 */
export class Cors {
  static EXPOSE_HEADERS = 'Content-Length, Content-Range, Accept-Ranges, ETag, Location';

  /** @param {string[]} origins */
  constructor(origins) {
    this.any = origins.includes('*');
    this.origins = new Set(origins.map((o) => o.toLowerCase()));
    this.allowMethods = new Set(['OPTIONS']);
    /** @type {Set<string>} */
    this.allowHeaders = new Set();
  }

  /**
   * Marks a scope as the home of browser routes, before any of them is registered in it.
   * @param {import('fastify').FastifyInstance} scope An encapsulated instance of its own.
   */
  routes(scope) {
    scope.addHook('onRoute', (route) => {
      const headers = route.config?.browserHeaders;
      if (!headers) throw new Error(`${route.method} ${route.url} is open to browsers and must declare config.browserHeaders`);
      for (const method of [route.method].flat()) this.allowMethods.add(method);
      for (const name of headers) this.allowHeaders.add(name);
    });
    return scope;
  }

  /**
   * A request header, as the handlers read it. `Content-Length` needs no declaration: the browser sets it itself.
   * @param {import('fastify').FastifyRequest} request
   * @param {string} name As declared, e.g. `X-File-Name`.
   * @returns {string|undefined}
   */
  static header(request, name) {
    const declared = request.routeOptions.config.browserHeaders;
    if (declared && name !== 'Content-Length' && !declared.includes(name)) throw new Error(`${request.routeOptions.url} reads ${name} without declaring it in config.browserHeaders`);
    const value = request.headers[name.toLowerCase()];
    return Array.isArray(value) ? value.join(', ') : value;
  }

  get enabled() {
    return this.any || this.origins.size > 0;
  }

  /**
   * Fastify `onRequest` hook: adds headers for allowed origins and answers preflights.
   * @param {import('fastify').FastifyRequest} request
   * @param {import('fastify').FastifyReply} reply
   */
  hook = async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin || !this.#allowed(origin)) {
      if (request.method === 'OPTIONS') return reply.code(204).send();
      return;
    }
    reply.header('access-control-allow-origin', this.any ? '*' : origin);
    if (!this.any) reply.header('vary', 'Origin');
    reply.header('access-control-expose-headers', Cors.EXPOSE_HEADERS);
    if (request.method === 'OPTIONS') {
      reply.header('access-control-allow-methods', [...this.allowMethods].join(', '));
      reply.header('access-control-allow-headers', [...this.allowHeaders].join(', '));
      reply.header('access-control-max-age', '600');
      return reply.code(204).send();
    }
  };

  /** @param {string} origin */
  #allowed(origin) {
    return this.any || this.origins.has(origin.toLowerCase());
  }
}
