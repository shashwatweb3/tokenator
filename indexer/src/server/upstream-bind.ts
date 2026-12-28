import { bindListenTo } from "./listen-host";

// OpenReader attaches SQL parameters to errors. A bigint filter otherwise masks
// a statement timeout during Apollo serialization. Only the upstream child loads
// this preload. Preserve exact decimal values, as in the processor.
if (!("toJSON" in BigInt.prototype)) {
  Object.defineProperty(BigInt.prototype, "toJSON", {
    configurable: true,
    writable: true,
    value(this: bigint) { return this.toString(); },
  });
}

/**
 * Preloaded (node --require) into squid-graphql-server by serve:prod: it listens on
 * GQL_UPSTREAM_HOST, the address the gateway connects to, never on every interface
 * (review 2026-12-04, R-13).
 */
bindListenTo(process.env.GQL_UPSTREAM_HOST?.trim() || "127.0.0.1");
