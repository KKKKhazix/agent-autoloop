// Node's HTTP server and nothing more: each request becomes a web Request for the kernel, each answer goes back out.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { LOCAL_HEADER } from "../kernel/http.ts";
import { makeHandler } from "./server.ts";

/** A connection from this machine: the owner's own terminal, as opposed to anything that came in over the network. */
const loopback = (address: string | undefined) => address !== undefined && /^(127\.|::1$|::ffff:127\.)/.test(address);

export function serve(port: number, host = "127.0.0.1", { commit = "dev" }: { commit?: string } = {}) {
  const runtime = makeHandler(commit);
  const server = createServer(async (req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      const body = !["GET", "HEAD"].includes(req.method!) && {
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
      };
      // The shell alone may say a request came from this machine: whatever the caller sent under that name is dropped
      // first. It is what separates the owner's terminal from the same hub's address reached over the network.
      const headers = new Headers(req.headers as HeadersInit);
      headers.delete(LOCAL_HEADER);
      if (loopback(req.socket.remoteAddress)) headers.set(LOCAL_HEADER, "1");
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers,
        signal: gone.signal,
        ...body,
      });
      const answer = await runtime.handle(request);
      // The rest of an unread body would be taken for the next request on this connection.
      if (!req.complete) res.setHeader("connection", "close");
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      if (!answer.body) return void res.end();
      Readable.fromWeb(answer.body as any)
        .on("error", () => res.destroy())
        .pipe(res);
    } catch (error) {
      console.error(error);
      if (res.headersSent) return void res.end();
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "中台出错了" }));
    }
  });
  server.on("close", runtime.close);
  server.listen({ port, host, backlog: 2048 });
  return server;
}
