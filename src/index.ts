import { config } from "./config.js";
import { connect, ensureIndexes } from "./db.js";
import { resolveExpectedIssuer } from "./hooks/handler.js";
import { buildApp } from "./web/server.js";

await connect();
await ensureIndexes();
await resolveExpectedIssuer();

const app = buildApp();
app.listen(config.port, "127.0.0.1", () => {
  console.log(`🦫 CapyAP listening on ${config.publicUrl}`);
  console.log(`   dashboard   ${config.publicUrl}/`);
  console.log(`   coder hook  ${config.coder.hookUrl}`);
  console.log(`   mcp         ${config.publicUrl}/mcp`);
});
