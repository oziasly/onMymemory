import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureStorageDirs } from "../config.js";
import { ensureIndexGitRepo } from "../core/audit.js";
import { openDatabase } from "../storage/sqlite.js";
import { dispatchTool, toolDefinitions } from "./tools.js";

async function main(): Promise<void> {
  ensureStorageDirs();
  ensureIndexGitRepo();
  openDatabase().close();

  const server = new Server(
    {
      name: "nexusmemory",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...toolDefinitions]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await dispatchTool(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
