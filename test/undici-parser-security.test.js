import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Exercise the undici copy that discord.js REST actually loads, even if it is nested.
const restRequire = createRequire(createRequire(import.meta.url).resolve("@discordjs/rest"));
const undiciUrl = pathToFileURL(restRequire.resolve("undici")).href;

test("discord.js REST undici survives a server closing while a response body is paused", () => {
  // GHSA-h5rf-4xrf-76mc: undici <6.29.2 threw an uncaught AssertionError from the socket
  // end handler here, terminating the bot process. Run in a child so a regression cannot
  // take down the test runner and is reported as a failure instead.
  const script = `
    import net from "node:net";
    import { once } from "node:events";
    import { setTimeout as delay } from "node:timers/promises";
    import { request } from ${JSON.stringify(undiciUrl)};
    const size = 64 * 1024;
    const server = net.createServer(socket => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\\r\\nContent-Length: " + size + "\\r\\nConnection: close\\r\\n\\r\\n");
        socket.write(Buffer.alloc(size, 0x61));
        socket.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { body } = await request("http://127.0.0.1:" + server.address().port + "/");
    // Leave the body unread so undici pauses the parser for backpressure.
    await delay(1000);
    let received = 0;
    for await (const chunk of body) received += chunk.length;
    server.close();
    console.log("received:" + received);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.doesNotMatch(child.stderr, /AssertionError/, child.stderr);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /received:65536/, "the complete body must still be delivered");
});
