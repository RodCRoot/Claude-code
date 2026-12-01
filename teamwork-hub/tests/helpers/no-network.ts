/**
 * Unit tests never reach a real provider. Every test file starts with `fetch` replaced by a function
 * that throws; a test that expects a provider call stubs its own fake (`vi.stubGlobal("fetch", …)`), and
 * `vi.unstubAllGlobals()` falls back to this guard, not to the real network.
 *
 * This matters on machines where an egress proxy adds real Stripe credentials to api.stripe.com requests:
 * a forgotten stub would otherwise talk to a real account.
 */
const blocked = async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`Unit tests must not use the network (unstubbed fetch to ${url})`);
};
globalThis.fetch = blocked as unknown as typeof fetch;
