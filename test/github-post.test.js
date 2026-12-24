import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { githubPost, MAX_RESPONSE_BYTES } from "../src/web/github-post.js";
import { createReportApp } from "../src/web/report-app.js";

// Local servers only: no request leaves 127.0.0.1/localhost and no real credential is used.
const headers = { Authorization: "token test-only-key", Accept: "application/vnd.github+json", "User-Agent": "tarkovtracker-webserver" };

/** @typedef {{ method?: string, url?: string, headers: http.IncomingHttpHeaders, body: string }} SeenRequest */
/** @typedef {(req: http.IncomingMessage, res: http.ServerResponse, body: string) => void} Handler */
/** @param {import("node:test").TestContext} t @param {Handler} handler @param {string} [host] */
async function listen(t, handler, host = "127.0.0.1") {
  /** @type {SeenRequest[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  server.listen(0, host);
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { requests, base: `http://${host === "127.0.0.1" ? "127.0.0.1" : "localhost"}:${/** @type {net.AddressInfo} */ (server.address()).port}` };
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} value @param {Record<string, string>} [extra] */
const json = (res, status, value, extra = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...extra });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
};

test("posts JSON with the caller's auth, accept and user-agent headers", async t => {
  const api = await listen(t, (req, res) => json(res, 201, { number: 7 }, { "X-GitHub-Request-Id": "abc" }));
  const response = await githubPost(`${api.base}/repos/example/dev/issues`, { title: "T", body: "B" }, { headers, timeout: 2000 });
  assert.deepEqual({ status: response.status, data: response.data }, { status: 201, data: { number: 7 } });
  assert.equal(response.headers["x-github-request-id"], "abc", "headers are a plain lowercase object like axios");
  assert.equal(api.requests.length, 1);
  const [sent] = api.requests;
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/repos/example/dev/issues");
  assert.deepEqual(JSON.parse(sent.body), { title: "T", body: "B" });
  assert.equal(sent.headers["content-type"], "application/json");
  assert.equal(sent.headers.authorization, "token test-only-key");
  assert.equal(sent.headers.accept, "application/vnd.github+json");
  assert.equal(sent.headers["user-agent"], "tarkovtracker-webserver");
});

test("non-2xx responses reject in the axios shape deliveryError reads, without retrying", async t => {
  const api = await listen(t, (req, res) => json(res, 403, { message: "You have exceeded a secondary rate limit" }, { "Retry-After": "120", "X-RateLimit-Remaining": "0" }));
  const err = await githubPost(`${api.base}/x`, {}, { headers }).then(() => assert.fail("must reject"), error => error);
  assert.equal(err.response.status, 403);
  assert.equal(err.response.headers["retry-after"], "120");
  assert.equal(err.response.headers["x-ratelimit-remaining"], "0");
  assert.equal(err.response.data.message, "You have exceeded a secondary rate limit");
  assert.equal(err.message, "Request failed with status code 403");
  assert.equal(api.requests.length, 1, "no automatic retry");
});

test("malformed and empty JSON bodies are kept as text instead of throwing", async t => {
  const api = await listen(t, (req, res) => req.url === "/bad" ? json(res, 500, "{not json") : json(res, 201, ""));
  const err = await githubPost(`${api.base}/bad`, {}).then(() => assert.fail("must reject"), error => error);
  assert.equal(err.response.status, 500);
  assert.equal(err.response.data, "{not json");
  assert.equal((await githubPost(`${api.base}/empty`, {})).data, "");
});

test("oversized response bodies are discarded at the size cap", async t => {
  const api = await listen(t, (req, res) => {
    res.writeHead(422, { "Content-Type": "application/json" });
    res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x61));
  });
  const err = await githubPost(`${api.base}/big`, {}).then(() => assert.fail("must reject"), error => error);
  assert.equal(err.response.status, 422);
  assert.equal(err.response.data, null);
});

test("same-origin redirects keep auth and body; cross-origin redirects drop Authorization", async t => {
  const other = await listen(t, (req, res) => json(res, 201, {}), "localhost");
  const api = await listen(t, (req, res) => {
    if (req.url === "/same") { res.writeHead(307, { Location: "/moved" }); return res.end(); }
    if (req.url === "/cross") { res.writeHead(307, { Location: `${other.base}/landed` }); return res.end(); }
    json(res, 201, {});
  });
  assert.equal((await githubPost(`${api.base}/same`, { title: "T" }, { headers })).status, 201);
  const moved = api.requests.find(request => request.url === "/moved");
  assert.ok(moved, "the redirect target must receive the request");
  assert.equal(moved.method, "POST");
  assert.equal(moved.headers.authorization, "token test-only-key");
  assert.deepEqual(JSON.parse(moved.body), { title: "T" });
  assert.equal((await githubPost(`${api.base}/cross`, { title: "T" }, { headers })).status, 201);
  assert.equal(other.requests.length, 1);
  assert.equal(other.requests[0].headers.authorization, undefined, "credentials must not cross origins");
  assert.equal(other.requests[0].headers["user-agent"], "tarkovtracker-webserver");
});

test("timeouts and caller cancellation reject with axios-compatible codes", async t => {
  const api = await listen(t, () => {}); // Never responds.
  const timedOut = await githubPost(`${api.base}/slow`, {}, { timeout: 50 }).then(() => assert.fail("must reject"), error => error);
  assert.equal(timedOut.code, "ECONNABORTED");
  assert.equal(timedOut.response, undefined);
  const controller = new AbortController();
  const pending = githubPost(`${api.base}/slow`, {}, { timeout: 5000, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const canceled = await pending.then(() => assert.fail("must reject"), error => error);
  assert.equal(canceled.code, "ERR_CANCELED");
});

test("a body that stalls after the headers is still bounded by the timeout", async t => {
  const api = await listen(t, (req, res) => { res.writeHead(201, { "Content-Type": "application/json" }); res.write("{"); });
  const err = await githubPost(`${api.base}/stall`, {}, { timeout: 100 }).then(() => assert.fail("must reject"), error => error);
  assert.equal(err.code, "ECONNABORTED");
});

test("connection failures expose the network error code", async t => {
  const closed = net.createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const { port } = /** @type {net.AddressInfo} */ (closed.address());
  await new Promise(resolve => closed.close(resolve));
  const err = await githubPost(`http://127.0.0.1:${port}/x`, {}).then(() => assert.fail("must reject"), error => error);
  assert.equal(err.code, "ECONNREFUSED");
  assert.equal(err.response, undefined);
});

test("the report app delivers through the fetch client and maps provider failures", async t => {
  /** @type {[number, unknown, Record<string, string>?][]} */
  const replies = [];
  const github = await listen(t, (req, res) => { const [status, value, extra] = /** @type {[number, unknown, Record<string, string>?]} */ (replies.shift()); json(res, status, value, extra); });
  /** @type {unknown[][]} */
  const logs = [];
  const app = createReportApp({
    env: { GITHUB_TOKEN: "test-only-key", REPO_DEV: "example/dev", ALLOWED_ORIGINS: "https://example.test" },
    logger: /** @type {Console} */ (/** @type {unknown} */ ({ error(/** @type {unknown[]} */ ...args) { logs.push(args); } })),
    githubPost: (url, data, options) => githubPost(url.replace("https://api.github.com", github.base), data, options)
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  let time = 0;
  const submit = async () => {
    time += 1;
    const response = await fetch(`http://127.0.0.1:${/** @type {net.AddressInfo} */ (server.address()).port}/issue`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.test", "X-Forwarded-For": `198.51.100.${time}` },
      body: JSON.stringify({ title: `Report ${time}`, discord: "tester", description: "details" })
    });
    return { status: response.status, body: await response.json() };
  };
  replies.push([201, { number: 1 }]);
  assert.deepEqual(await submit(), { status: 200, body: { ok: true } });
  assert.equal(github.requests[0].url, "/repos/example/dev/issues");
  assert.equal(github.requests[0].headers.authorization, "token test-only-key");
  replies.push([422, "{not json"]);
  const rejected = await submit();
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.error.code, "delivery_rejected");
  assert.deepEqual(logs.at(-1), ["Report delivery failed", { route: "issue", status: 422, code: "delivery_rejected" }]);
  replies.push([403, { message: "You have exceeded a secondary rate limit" }, { "Retry-After": "30" }]);
  const limited = await submit();
  assert.equal(limited.status, 503);
  assert.equal(limited.body.error.code, "provider_rate_limit");
  assert.equal(limited.body.retryAfterSeconds, 30);
});
