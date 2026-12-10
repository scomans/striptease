// Runs the MCP server without Electron (development and CLI testing).
// Env: STRIPTEASE_MCP_PORT (default 47110), STRIPTEASE_MCP_TOKEN (default: random),
// STRIPTEASE_MCP_PUBLISH=1 writes the state file for the striptease-mcp bridge.
import { startMcpServer } from './mcp';

const port = Number(process.env.STRIPTEASE_MCP_PORT ?? 47110);
startMcpServer(port, process.env.STRIPTEASE_MCP_TOKEN, process.env.STRIPTEASE_MCP_PUBLISH === '1').then((info) => {
  console.log(JSON.stringify(info));
});
