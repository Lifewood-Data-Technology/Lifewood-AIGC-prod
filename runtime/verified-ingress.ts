import { AsyncLocalStorage } from "node:async_hooks";

// vinext bundles handlers separately from the Node listener. Share the server-owned
// context across both modules without serializing transport trust into HTTP headers.
const key = Symbol.for("lifewood.verified-public-ingress.v1");
const stores = globalThis as typeof globalThis & { [key: symbol]: AsyncLocalStorage<boolean> | undefined };
export const verifiedIngress = stores[key] ??= new AsyncLocalStorage<boolean>();
