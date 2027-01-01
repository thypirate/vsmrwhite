import { DurableObject } from "cloudflare:workers";

export { Scoreboard } from "./scoreboard";

export class Room extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return new Response("not found", { status: 404 });
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
