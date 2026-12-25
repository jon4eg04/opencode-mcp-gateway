export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type BridgeConfig = {
  host: string;
  port: number;
 autoPort: boolean;
 allowedHosts: string[];
 allowedRoots: string[];
  bridgeToken?: string;
  opencodeBaseUrl?: string;
  opencodeBin: string;
  opencodeHost: string;
  opencodePortStart: number;
  opencodeUsername: string;
  opencodePassword?: string;
  stateDir: string;
  tunnel: "none" | "cloudflare" | "tailscale";
 tailscaleBin: string;
  cloudflaredBin: string;
};

export type BridgeSession = {
  bridgeSessionId: string;
  opencodeSessionId: string;
  repoPath: string;
  baseUrl: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
};

export type ToolResult<T extends JsonValue = JsonValue> = {
  isError?: boolean;
  structuredContent: T;
  content: Array<{ type: "text"; text: string }>;
};
