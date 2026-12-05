import dotenv from "dotenv";

dotenv.config({ quiet: true });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return value;
}

export const config = {
  port: Number(process.env.CAPYAP_PORT ?? 4100),
  publicUrl: process.env.CAPYAP_PUBLIC_URL ?? "http://127.0.0.1:4100",

  mongo: {
    uri: required("MONGODB_URI"),
    db: process.env.MONGODB_DB ?? "capyap",
  },

  voyage: {
    apiKey: process.env.VOYAGE_API_KEY ?? "",
    model: process.env.VOYAGE_MODEL ?? "voyage-3.5",
    dims: 1024,
  },

  archil: {
    apiKey: process.env.ARCHIL_API_KEY ?? "",
    region: process.env.ARCHIL_REGION ?? "aws-us-east-1",
    diskName: process.env.ARCHIL_EVIDENCE_DISK ?? "capyap-evidence",
  },

  coder: {
    url: process.env.CODER_URL ?? "http://127.0.0.1:3000",
    // The hook URL is also the JWT audience Coder signs into every dispatch.
    hookUrl: process.env.CODER_CHAT_HOOK_URL ?? "http://127.0.0.1:4100/hooks/coder",
    hookSecret: process.env.CODER_CHAT_HOOK_SECRET ?? "",
    // Optional: pin the issuer (Coder deployment ID). Fetched from Coder at startup when empty.
    deploymentId: process.env.CODER_DEPLOYMENT_ID ?? "",
    sessionToken: process.env.CODER_SESSION_TOKEN ?? "",
  },

  // Token the Coder workspace presents when it calls the CapyAP MCP endpoint.
  mcpToken: process.env.CAPYAP_MCP_TOKEN ?? "",

  policy: {
    approvalThresholdCents: Number(process.env.CAPYAP_APPROVAL_THRESHOLD_CENTS ?? 1_000_000), // $10,000
    vendorDailyLimitCents: Number(process.env.CAPYAP_VENDOR_DAILY_LIMIT_CENTS ?? 2_500_000), // $25,000
    receiptTtlSeconds: 300,
  },
};

export type Config = typeof config;
