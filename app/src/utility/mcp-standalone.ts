// Runs the MCP server without Electron (development and CLI testing).
// Env: STRIPTEASE_MCP_PORT (default 47110), STRIPTEASE_MCP_TOKEN (default: random).
import { startMcpServer } from './mcp';

const port = Number(process.env.STRIPTEASE_MCP_PORT ?? 47110);
startMcpServer(port, process.env.STRIPTEASE_MCP_TOKEN).then((info) => {
  console.log(JSON.stringify(info));
});
