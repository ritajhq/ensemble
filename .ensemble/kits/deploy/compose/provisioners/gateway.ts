import * as KitSdk from "@ensemble/kit-sdk";
import { PROJECT_NETWORK } from "../compose-document.ts";
import { caddyfile, type Route, routeMatch, type Tls } from "./caddy-config.ts";
import { LocalProxy } from "./local-proxy.ts";

/**
 * Caddy's own official image, and the reason this kit's gateway is Caddy:
 * `tls internal` is a single directive — Caddy mints a local CA, issues and
 * rotates the leaf certs itself, and serves them with no cert file to
 * generate, mount or reload from here. Anything leaner (nginx) means
 * rendering a CA and a leaf, mounting both, and handling renewal, i.e.
 * rebuilding this inside the kit. A local-only dev ingress is exactly the
 * case that trades little for it.
 */
const CADDY_IMAGE = "caddy:2.11-alpine";

interface HostListener {
  readonly scheme: "http" | "https";
  readonly hostPort: number;
  readonly containerPort: number;
}

/**
 * How the gateway is reached on the host when nothing fronts it, per `Tls` —
 * see `gatewayProvisioner` for why HTTPS publishes 8443 alone. 8443 maps
 * Caddy's own 443 and is the port every app's own origins in this repo
 * already spell (`https://<host>.localhost:8443`).
 */
const HOST_LISTENERS: Readonly<Record<Tls, HostListener>> = {
  internal: { scheme: "https", hostPort: 8443, containerPort: 443 },
  none: { scheme: "http", hostPort: 80, containerPort: 80 },
};

/**
 * One entrypoint per distinct (service, host) pair, in declaration order, with
 * every path routed there: what `ens develop` lists as the links to open. A
 * route with no host is Caddy's catch-all, reached as `localhost`; a default
 * port (80 over plain HTTP) is left out of the URL, as a browser would.
 */
export function gatewayEntrypoints(
  routes: readonly Route[],
  tls: Tls,
): KitSdk.Deploy.Render.Entrypoint[] {
  const { scheme, hostPort } = HOST_LISTENERS[tls];
  const entrypoints = new Map<
    string,
    { service: string; url: string; paths: string[] }
  >();
  for (const route of routes) {
    const host = route.host || "localhost";
    const key = `${route.target.service} ${host}`;
    const entrypoint = entrypoints.get(key) ?? {
      service: route.target.service,
      url: new URL(`${scheme}://${host}:${hostPort}`).origin,
      paths: [],
    };
    entrypoint.paths.push(routeMatch(route));
    entrypoints.set(key, entrypoint);
  }
  return [...entrypoints.values()];
}

/**
 * Narrows a gateway's resolved `networks` param to its network names: absent
 * is none, and anything but a list of strings (say a plain, non-`list`
 * variable) is rejected rather than rendered as a network named after it.
 */
function ingressNetworks(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value;
  }
  throw new Error(
    `A gateway's networks must be a list of network names (got ${
      JSON.stringify(value)
    }) — a variable feeding it needs \`type: list\`.`,
  );
}

/**
 * Fulfills `gateway` (Caddy) on compose — the only kit this Type is
 * implemented on (`../../../../source/core/core/deploy/contracts/seeds/
 * gateway.ts`'s own comment explains why there's no aws provisioner).
 * `routes` arrives here already resolved: each entry's `target.port` was a
 * `${compute.<name>.<port>}` reference, baked to a bare number by render
 * time same as every other compute-port reference; `target.service` was
 * always a plain string, never a reference, so it passes through untouched
 * (`gateway.v1`'s own contract comment explains why the two are split apart
 * rather than one combined reference).
 *
 * The generated `Caddyfile` becomes a compose `configs:` entry with inline
 * `content:` — no host file to write and no second artifact for `present()`
 * to emit, the same "everything lives inside compose.yaml itself" shape
 * `relational`'s own named volume already uses for its persistent storage.
 * Mounted at the image's own default path, so nothing has to pass `--config`.
 *
 * Two things about the service entry are load-bearing rather than incidental:
 *
 * - `networks` lists the manifest's ingress networks **and** the project's
 *   own network. Every compute the gateway routes to sits on the latter
 *   (only the gateway itself joins an ingress network), and a reverse proxy
 *   can only reach an upstream it shares a network with — without this the
 *   generated config names hosts this container has no route to, and Caddy
 *   resolves upstreams when it loads its config, so the gateway doesn't
 *   degrade, it fails to start.
 * - `/data` gets a named volume. That's where Caddy keeps the local CA, so a
 *   recreated container without one mints a fresh CA and silently invalidates
 *   whatever the developer already trusted (`ci/scripts/trust-gateway-ca.sh`
 *   in this repo's own portal).
 *
 * Ports are published only when the manifest gives the gateway no ingress
 * networks: then nothing fronts it and the host is the only way in (`ens
 * develop`, browsing `https://<host>:8443`). With ingress networks, whatever
 * sits on them (a host-level proxy, a tunnel) reaches it there, so it binds
 * no host port at all — nothing on the host can reach it around that proxy,
 * and two such stacks on one host never fight over port 80.
 *
 * Who ends TLS is the host's concern, not the manifest's, so it is derived
 * rather than declared. A gateway on ingress networks always serves plain
 * HTTP: in a development session the shared `LocalProxy` ends TLS in front of
 * it, on a real host the host's own proxy or tunnel does. A gateway nothing
 * fronts ends TLS itself in a development session (`tls internal`, so the
 * developer browses HTTPS), and serves plain HTTP elsewhere, where whatever
 * the host puts in front of its port ends it.
 *
 * A gateway on ingress networks carries, in every mode, the labels the shared
 * `LocalProxy` routes its hosts by. They do nothing on a host without one;
 * `ens develop` starts the proxy (`../watch.ts`), so the hosts a manifest
 * describes for a real host answer there too. Outside a development session
 * they ask for plain HTTP, for a host whose own caddy-docker-proxy sits
 * behind a tunnel that terminates TLS.
 *
 * Published on `8443:443` when it ends TLS itself, `80:80` otherwise — HTTPS
 * only in the former case, deliberately: Caddy's automatic HTTP→HTTPS
 * redirect names Caddy's own 443, which a host-side 8443 mapping can't
 * reflect, so publishing 80 alongside it would only produce redirects to a
 * port nothing is listening on. A development session binds them to loopback,
 * as it does a compute's published ports; the shared `LocalProxy` is the one
 * thing that stays on every interface.
 */
/**
 * Ships the rendered Caddyfile into a gateway that is already running, through
 * Caddy's admin API (`POST /load`, on the container's own loopback, so it is
 * never exposed). Compose reads an inline `configs:` entry when it creates or
 * starts a container and leaves one that is already running alone, so a
 * redeploy that adds a route would leave the gateway serving the old ones
 * until something restarts it.
 *
 * Which is also why there is nothing to wait for: a gateway compose is about
 * to create or start mounts this very Caddyfile, so the only case that needs
 * the load is a gateway already up — and one already up has its admin API up
 * with it. Checking that, and only that, keeps this clear of the apply it runs
 * alongside, which a watch session starts at the same moment: driving compose
 * from here instead (an `up` to wait on the container) races that apply and
 * makes it fail outright on a container-name conflict. The few retries are
 * immediate, for the instant a container reports running before Caddy has
 * bound its admin API; a rejection is Caddy's to explain, and busybox `wget`
 * gives only the status, so the answer points at the logs where it is.
 */
export function caddyReloadScript(service: string, config: string): string {
  return `if [ -z "$(docker compose -f "$ENS_ARTIFACT_PATH" -p "$ENS_DEPLOYMENT_NAME" ps -q ${service})" ]; then
  exit 0
fi
for attempt in 1 2 3; do
  if answer=$(docker compose -f "$ENS_ARTIFACT_PATH" -p "$ENS_DEPLOYMENT_NAME" exec -T ${service} \\
    wget -qO- --header 'Content-Type: text/caddyfile' --post-file=/dev/stdin http://127.0.0.1:2019/load <<'ENS_CADDYFILE' 2>&1
${config.trimEnd()}
ENS_CADDYFILE
  ); then exit 0; fi
done
echo "${service}: Caddy didn't take its Caddyfile: \${answer}" >&2
echo "see: docker compose -p $ENS_DEPLOYMENT_NAME logs ${service}" >&2
exit 1`;
}

/**
 * The name a gateway answers to on its ingress networks when the manifest
 * gives it no `alias`: its compose project's own, which compose interpolates
 * from `-p` at apply time — the deployment name, unique per checkout and
 * instance. Left to compose rather than rendered, since the render never
 * knows it, and so the committed artifact stays the same for every instance.
 */
export const PROJECT_ALIAS = "${COMPOSE_PROJECT_NAME}";

/**
 * What the gateway's `networks` entry renders: the plain list when it joins
 * no ingress network, otherwise a map putting its alias on every ingress
 * network. Every gateway's service is named alike (`gateway`), so several
 * stacks sharing one ingress network would otherwise answer each other's
 * lookups for it; the alias is what lets one router reach exactly one of
 * them. The project's own network keeps its default name only: the alias is
 * for whatever reaches in from the ingress network.
 */
function networkAttachments(
  ingress: readonly string[],
  alias: string,
): readonly string[] | Record<string, unknown> {
  if (ingress.length === 0) return [PROJECT_NETWORK];
  return {
    ...Object.fromEntries(ingress.map((name) => [name, { aliases: [alias] }])),
    [PROJECT_NETWORK]: null,
  };
}

/**
 * Where a router on the gateway's ingress networks reaches it: Caddy's own
 * listener for `tls` (nothing is published, so the container port is the
 * one), and every distinct host its routes match, in declaration order. No
 * `alias` when the manifest gave none: the gateway then answers to its
 * deployment's name (`PROJECT_ALIAS`), which whoever records the deployment
 * fills in.
 */
export function gatewayIngress(
  service: string,
  networks: readonly string[],
  alias: string | undefined,
  routes: readonly Route[],
  tls: Tls,
): KitSdk.Deploy.Render.Ingress {
  const { scheme, containerPort } = HOST_LISTENERS[tls];
  return {
    service,
    networks,
    ...(alias === undefined ? {} : { alias }),
    scheme,
    port: containerPort,
    hosts: [...new Set(routes.map((route) => route.host))],
  };
}

/**
 * The links of a gateway reached through the local proxy: one per distinct
 * (service, host) pair, HTTPS on the proxy's 443, so no port. A wildcard host
 * is every name under it, not one to open, and a route with no host has no
 * name the proxy could match.
 */
export function proxiedEntrypoints(
  routes: readonly Route[],
): KitSdk.Deploy.Render.Entrypoint[] {
  const entrypoints = new Map<
    string,
    { service: string; url: string; paths: string[] }
  >();
  for (const route of routes) {
    if (route.host === "" || route.host.startsWith("*")) continue;
    const key = `${route.target.service} ${route.host}`;
    const entrypoint = entrypoints.get(key) ?? {
      service: route.target.service,
      url: `https://${route.host}`,
      paths: [],
    };
    entrypoint.paths.push(routeMatch(route));
    entrypoints.set(key, entrypoint);
  }
  return [...entrypoints.values()];
}

export function gatewayProvisioner(): KitSdk.Deploy.Provisioner {
  return {
    // deno-lint-ignore require-await
    matches: async (resource) => resource.declaration.type === "gateway",
    // deno-lint-ignore require-await
    describe: async () => "gateway (Caddy reverse proxy)",
    // deno-lint-ignore require-await
    provision: async (request) => {
      const configName = `${request.name}-caddyfile`;
      const volumeName = `${request.name}-data`;
      const routes = request.params.routes as readonly Route[];
      const ingress = ingressNetworks(request.params.networks);
      const tls: Tls = ingress.length === 0 && request.development === true
        ? "internal"
        : "none";
      const alias = request.params.alias as string | undefined;
      const config = caddyfile(routes, tls);
      const listener = HOST_LISTENERS[tls];
      const proxy = ingress.length > 0
        ? new LocalProxy(ingress, request.development === true)
        : undefined;

      return {
        fragment: {
          category: request.category,
          name: request.name,
          content: {
            service: {
              image: CADDY_IMAGE,
              ...(ingress.length === 0
                ? {
                  ports: [
                    `${
                      request.development ? "127.0.0.1:" : ""
                    }${listener.hostPort}:${listener.containerPort}`,
                  ],
                }
                : {}),
              networks: networkAttachments(ingress, alias ?? PROJECT_ALIAS),
              ...(proxy ? { labels: proxy.labelsFor(routes) } : {}),
              configs: [
                { source: configName, target: "/etc/caddy/Caddyfile" },
              ],
              volumes: [`${volumeName}:/data`],
              // `class: critical`: back after a crash or a reboot, as every
              // other kind of resource here.
              ...(request.class === "critical" ? { restart: "always" } : {}),
            },
            configs: {
              [configName]: { content: config },
            },
            volumes: { [volumeName]: {} },
          },
        },
        outputs: {},
        initCommands: [{
          name: `${request.name}-caddy-reload`,
          run: caddyReloadScript(request.name, config),
        }],
        entrypoints: ingress.length === 0
          ? gatewayEntrypoints(routes, tls)
          : proxiedEntrypoints(routes),
        ...(ingress.length > 0
          ? {
            ingresses: [
              gatewayIngress(request.name, ingress, alias, routes, tls),
            ],
          }
          : {}),
      };
    },
  };
}
