import type { Server } from "@grpc/grpc-js";

export function shutdown(server: Pick<Server, "tryShutdown" | "forceShutdown">, graceMs = 2000) {
  return new Promise<void>(resolve => {
    // forceShutdown can destroy a session without ever firing the pending
    // tryShutdown callback. Both paths must settle the worker lifetime.
    const timer = setTimeout(() => {
      server.forceShutdown();
      resolve();
    }, graceMs);
    server.tryShutdown(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
