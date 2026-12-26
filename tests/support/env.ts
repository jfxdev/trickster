// Test-only values; long and varied enough to pass the startup checks.
export const PASSWORD = 'correct horse battery staple';
export const API_KEY = '0f9d2b7c4e1a8c6f5b3d9a2e7c4f1b8d';
export const ENV: NodeJS.ProcessEnv = {
  TRICKSTARR_PASSWORD: PASSWORD,
  TRICKSTARR_API_KEY: API_KEY,
  TRICKSTARR_PORT: '0',
  // Tests have no proxy that ends TLS. Those about TLS set this back.
  TRICKSTARR_ALLOW_INSECURE_HTTP: 'true',
};

export function captureLogs() {
  const lines: string[] = [];
  return {
    lines,
    destination: { write: (line: string) => void lines.push(line) },
    text: () => lines.join(''),
  };
}
