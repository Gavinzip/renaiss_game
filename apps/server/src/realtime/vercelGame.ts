import { createServer, type IncomingMessage } from "node:http";
import { createGameHttpApp } from "../http/application";
import { attachSocketGateway } from "./attachSocketGateway";
import { readWorkerHealth } from "./workerHealth";

function restoreRoute(request: IncomingMessage) {
  const url = new URL(request.url ?? "/", "http://localhost");
  const route = url.searchParams.get("__renaiss_route");
  if (url.pathname !== "/api/game" || !route || !/^(?:health$|api\/[A-Za-z0-9/_-]+$|socket\.io\/$)/.test(route)) return;
  url.searchParams.delete("__renaiss_route");
  request.url = "/" + route + url.search;
}

const app = createGameHttpApp(readWorkerHealth);
const server = createServer((request, response) => {
  restoreRoute(request);
  app(request, response);
});
server.on("upgrade", restoreRoute);
attachSocketGateway(server);

export default server;
