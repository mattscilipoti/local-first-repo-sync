// Serves a FakeGitHub over plain HTTP on localhost, so a program in another language can talk to the very same
// repository a JavaScript device uses in-process. Test tooling only: it is not part of the package.
import http from "node:http";

/** Start serving `github`; resolves to { baseUrl, close }. */
export async function serveFake(github) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    // The fake reads headers by their usual capitalisation; Node lowercases them.
    const headers = {};
    if (req.headers.authorization) headers.Authorization = req.headers.authorization;
    if (req.headers["if-none-match"]) headers["If-None-Match"] = req.headers["if-none-match"];
    const body = Buffer.concat(chunks).toString("utf8");
    const response = await github.fetch(`http://localhost${req.url}`, {
      method: req.method,
      headers,
      body: body || undefined,
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
