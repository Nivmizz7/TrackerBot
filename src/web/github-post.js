// Minimal JSON POST over Node's built-in fetch, replacing axios.post for the single
// GitHub issue call. Results keep the axios shape that deliveryError() reads:
// resolve { status, headers, data } on 2xx; reject with { response: { status, headers, data } }
// otherwise, or with an error whose `code` names the network failure.
// No retries and, unlike axios, no redirects. The body is a one-shot stream so fetch cannot
// resend it (it replays a buffered body after a 421), and a 3xx rejects like any non-2xx.
// Content-Length is set explicitly because fetch would otherwise send a stream chunked.
// If reading the body fails, the error still carries the response status and headers.
// Node fetch uses HTTP(S)_PROXY only when NODE_USE_ENV_PROXY=1 is set.
export const MAX_RESPONSE_BYTES = 256 * 1024;

/** @param {Response} response @returns {Promise<string | null>} */
async function readBody(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** @param {string | null} text */
function parseBody(text) {
  if (text === null || text === "") return text === null ? null : "";
  try { return JSON.parse(text); } catch { return text; }
}

/** @param {any} err @param {AbortSignal} signal */
function requestError(err, signal) {
  if (err?.name === "TimeoutError" || (err?.name === "AbortError" && signal.reason?.name === "TimeoutError")) {
    return Object.assign(new Error("GitHub request timed out"), { code: "ECONNABORTED" });
  }
  if (err?.name === "AbortError") return Object.assign(new Error("GitHub request canceled"), { code: "ERR_CANCELED" });
  const cause = err?.cause;
  const code = cause?.code ?? cause?.errors?.find((/** @type {any} */ error) => error?.code)?.code ?? err?.code;
  return Object.assign(new Error("GitHub request failed"), { code });
}

/**
 * @param {string} url
 * @param {unknown} data JSON-serializable request body.
 * @param {{ headers?: Record<string, string>, timeout?: number, signal?: AbortSignal, fetchImpl?: typeof fetch }} [options]
 */
export async function githubPost(url, data, { headers = {}, timeout = 10_000, signal, fetchImpl = fetch } = {}) {
  const payload = Buffer.from(JSON.stringify(data));
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  let body;
  try {
    response = await fetchImpl(url, /** @type {RequestInit & { duplex: "half" }} */ ({
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers, "Content-Length": String(payload.byteLength) },
      body: new Blob([payload]).stream(),
      duplex: "half",
      redirect: "manual",
      signal: combined
    }));
    body = parseBody(await readBody(response));
  } catch (err) {
    const failure = requestError(err, combined);
    if (!response) throw failure;
    throw Object.assign(failure, { response: { status: response.status, headers: Object.fromEntries(response.headers), data: null } });
  }
  const result = { status: response.status, headers: Object.fromEntries(response.headers), data: body };
  if (response.status >= 200 && response.status < 300) return result;
  throw Object.assign(new Error(`Request failed with status code ${response.status}`), { response: result });
}
