// Values that must never leave the Action in a log, a report or an API call (#208).
//
// The RPC URL is masked with core.setSecret, but a URL can hold its API key in its path or its
// query string, and other tools may log only that part. The signing key comes from the step's
// environment. Every text the Action did not write itself (core's output, an error message) is
// passed through redactSecrets before it is logged or published.
export function secretValues(rpcUrl: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  const add = (value: string | undefined): void => {
    const v = (value || '').trim();
    if (v.length >= 4) values.add(v);
  };
  if (rpcUrl) {
    add(rpcUrl);
    try {
      const url = new URL(rpcUrl);
      add(url.password);
      add(url.username);
      for (const segment of url.pathname.split('/')) add(segment);
      for (const [key, value] of url.searchParams) {
        add(key);
        add(value);
      }
      add(decodeURIComponent(url.pathname));
      add(decodeURIComponent(url.search));
    } catch {
      // Not a URL: the full value is already covered.
    }
  }
  add(env.BUDGET_GATE_SECRET_KEY);
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('***');
  }
  return out;
}
