// Liveness only. A refusing source or a draining server must not restart the container.
const response = await fetch(`http://127.0.0.1:${process.env.TRICKSTARR_PORT}/healthz`, {
  signal: AbortSignal.timeout(4000),
}).catch(() => undefined);
process.exit(response?.ok ? 0 : 1);
