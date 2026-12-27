import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  NATIVE_PERMISSION_CAPABILITY_ID,
  TOOL_CAPABILITY_IDS
} from "../mcp/capabilities.js";
import {
  PROJECT_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  registerToolCatalog,
  type JsonObject,
  type ProjectToolName,
  type ToolHandlerMap,
  type ToolName
} from "../mcp/catalog.js";
import { ToolError, type ToolErrorCode } from "../mcp/results.js";
import { omitExperimentalToolExecution } from "../mcp/sdk-compat.js";
import type { HubConfig, HubNodeConfig } from "./config.js";
import {
  HUB_OPERATION_DEADLINE_MS,
  HUB_PER_NODE_CONCURRENCY,
  HUB_PROBE_CONCURRENCY,
  HUB_PROBE_DEADLINE_MS,
  HUB_TOTAL_CONCURRENCY
} from "./limits.js";
import {
  HubNodeClient,
  HubNodeClientError,
  type HubNodeClientOptions,
  type NodeFailureCategory,
  type NodeRawToolOutcome
} from "./node-client.js";
import { HubRouteRegistry } from "./registry.js";
import {
  FORWARDED_TOOL_RESULT_SCHEMAS,
  nodeHealthResultSchema,
  nodeListProjectsResultSchema
} from "./result-schemas.js";

export type HubRuntimeOptions = {
  operationDeadlineMs?: number;
  probeDeadlineMs?: number;
  perNodeConcurrency?: number;
  totalConcurrency?: number;
  probeConcurrency?: number;
  nodeClientOptions?: HubNodeClientOptions;
  createNodeClient?: (node: HubNodeConfig) => HubNodeClient;
};

const HUB_DESCRIPTION_OVERRIDES: Partial<Record<ToolName, string>> = {
  bridge_health:
    "Report safe multi-node Hub readiness, per-node authenticated contract and backend status, aggregate availability, automated capability evidence and explicit limitations without secrets, endpoints or internal paths.",
  list_projects:
    "List explicitly configured Hub projects by stable global projectId and name across nodes, including nodeId, node display name and explicit available/limited/offline status; partial results are explicit and deterministic."
};

const HUB_LIMITATIONS = [
  "Hub routing is a single-operator static route snapshot over explicitly configured trusted nodes; a compromised node or Hub is outside the security guarantees.",
  "Automated Hub tests are not live acceptance; staged live deployment, synthetic smoke and rollback remain separate operator-approved steps.",
  "Each node owns native OpenCode permissions, project and session scope, busy/write guards, idempotency, cursors, redaction, sensitive-path policy and local limits; Hub is not full DLP.",
  "A healthy node does not prove other nodes or projects work; inspect per-node status and explicit partial/offline entries.",
  "Hub does not expose raw OpenCode APIs, arbitrary URLs, headers, shell/tunnel management, permission approval, auto-registration or release mutations."
];

const TOOL_ERROR_CODES: ReadonlySet<ToolErrorCode> = new Set<ToolErrorCode>([
  "VALIDATION",
  "AUTH",
  "SCOPE",
  "NOT_FOUND",
  "BUSY",
  "UPSTREAM_UNAVAILABLE",
  "TIMEOUT_OR_UNKNOWN",
  "PROTOCOL",
  "UNSUPPORTED",
  "UNKNOWN"
]);

type NodeState = {
  config: HubNodeConfig;
  client: HubNodeClient;
  active: number;
};

type NodeHealthProbe = {
  nodeId: string;
  nodeName: string;
  status: "ok" | "degraded" | "unavailable";
  reachable: boolean;
  authenticated: boolean;
  compatible: boolean;
  version: string | null;
  backend: {
    available: boolean;
    compatible: boolean;
    version: string | null;
  } | null;
  projectCount: number;
  failureCategory: string | null;
};

type NodeProjectProbe = {
  nodeId: string;
  nodeName: string;
  status: "available" | "limited" | "offline";
  issue: string | null;
  projects: Map<string, { available: boolean; issue: string | null }>;
};

export type HubHealthResult = {
  ok: true;
  mode: "hub";
  gateway: { name: string; version: string };
  authMode: "bearer" | "oauth2";
  status: "ok" | "degraded" | "unavailable";
  nodes: NodeHealthProbe[];
  summary: {
    nodeCount: number;
    healthyNodeCount: number;
    degradedNodeCount: number;
    unavailableNodeCount: number;
    projectCount: number;
  };
  capabilities: Array<{
    id: string;
    available: boolean;
    scope: string;
    evidence: string;
    verification: "automated_hub_contract";
  }>;
  verification: {
    automated: string[];
    liveHubAcceptance: "not_claimed";
  };
  limitations: string[];
};

export type HubProjectsResult = {
  projects: Array<{
    id: string;
    name: string;
    available: boolean;
    nodeId: string;
    nodeName: string;
    status: "available" | "limited" | "offline";
    issue: string | null;
  }>;
  partial: boolean;
  nodes: Array<{
    nodeId: string;
    nodeName: string;
    status: "available" | "limited" | "offline";
    projectCount: number;
    availableProjectCount: number;
    issue: string | null;
  }>;
  limitations: string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function runBounded<T>(
  count: number,
  limit: number,
  worker: (index: number) => Promise<T>
): Promise<T[]> {
  const results = new Array<T>(count);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, count) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= count) return;
      results[index] = await worker(index);
    }
  });
  await Promise.all(workers);
  return results;
}

function categoryFailure(category: NodeFailureCategory): string {
  switch (category) {
    case "unreachable":
      return "node_unreachable";
    case "timeout":
      return "node_timeout";
    case "aborted":
      return "node_cancelled";
    case "auth":
      return "node_auth_failed";
    case "busy":
      return "node_busy";
    case "unavailable":
      return "node_unavailable";
    case "protocol":
      return "node_protocol";
    case "incompatible":
      return "node_incompatible";
  }
}

function preflightToolError(category: NodeFailureCategory): ToolError {
  switch (category) {
    case "auth":
      return new ToolError(
        "UPSTREAM_UNAVAILABLE",
        "Configured node authentication failed",
        false
      );
    case "incompatible":
      return new ToolError("UNSUPPORTED", "Configured node is incompatible", false);
    case "protocol":
      return new ToolError(
        "PROTOCOL",
        "Configured node returned an invalid response",
        false
      );
    case "busy":
      return new ToolError("BUSY", "Configured node is busy", true);
    case "aborted":
      return new ToolError("UPSTREAM_UNAVAILABLE", "Configured node request was cancelled", false);
    case "timeout":
    case "unreachable":
    case "unavailable":
      return new ToolError("UPSTREAM_UNAVAILABLE", "Configured node is unavailable", true);
  }
}

function dispatchToolError(
  toolName: ProjectToolName,
  error: HubNodeClientError
): ToolError {
  if (error.category === "auth") {
    return new ToolError(
      "UPSTREAM_UNAVAILABLE",
      "Configured node authentication failed",
      false
    );
  }
  if (error.category === "busy") {
    return new ToolError("BUSY", "Configured node is busy", true);
  }
  if (WRITE_TOOL_NAMES.has(toolName)) {
    const reconcile =
      toolName === "opencode_create_session" || toolName === "opencode_send_message";
    return new ToolError(
      "TIMEOUT_OR_UNKNOWN",
      reconcile
        ? "Node request outcome is unknown; reconcile using the same projectId and requestId before retrying."
        : "Node request outcome is unknown; inspect the session state before retrying.",
      false
    );
  }
  switch (error.category) {
    case "incompatible":
      return new ToolError("UNSUPPORTED", "Configured node is incompatible", false);
    case "protocol":
      return new ToolError(
        "PROTOCOL",
        "Configured node returned an invalid response",
        false
      );
    case "timeout":
    case "unreachable":
    case "unavailable":
    case "aborted":
      return new ToolError("UPSTREAM_UNAVAILABLE", "Configured node is unavailable", true);
  }
}

function requireStringEqual(
  value: unknown,
  expected: unknown,
  label: string
): void {
  if (value !== expected) {
    throw new Error(`Node result ${label} mismatch`);
  }
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`Node result ${label} mismatch`);
  return value;
}

function optionalStringArg(
  args: Record<string, unknown>,
  key: string
): string | null {
  const value = args[key];
  if (value === undefined) return null;
  if (typeof value !== "string") throw new Error(`Invalid ${key} argument`);
  return value;
}

export class HubRuntime {
  readonly config: HubConfig;
  readonly registry: HubRouteRegistry;
  private readonly options: Required<
    Pick<
      HubRuntimeOptions,
      | "operationDeadlineMs"
      | "probeDeadlineMs"
      | "perNodeConcurrency"
      | "totalConcurrency"
      | "probeConcurrency"
    >
  >;
  private readonly nodes: NodeState[];
  private readonly nodeById: Map<string, NodeState>;
  private readonly protectedStrings: readonly string[];
  private readonly runtimeController = new AbortController();
  private totalActive = 0;
  private closed = false;

  constructor(config: HubConfig, options: HubRuntimeOptions = {}) {
    this.config = config;
    this.registry = new HubRouteRegistry(config.nodes);
    this.options = {
      operationDeadlineMs: options.operationDeadlineMs ?? HUB_OPERATION_DEADLINE_MS,
      probeDeadlineMs: options.probeDeadlineMs ?? HUB_PROBE_DEADLINE_MS,
      perNodeConcurrency: options.perNodeConcurrency ?? HUB_PER_NODE_CONCURRENCY,
      totalConcurrency: options.totalConcurrency ?? HUB_TOTAL_CONCURRENCY,
      probeConcurrency: options.probeConcurrency ?? HUB_PROBE_CONCURRENCY
    };
    for (const [label, value] of Object.entries(this.options)) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`Hub runtime ${label} must be a positive integer`);
      }
    }
    const createClient =
      options.createNodeClient ??
      ((node: HubNodeConfig) =>
        new HubNodeClient(node, options.nodeClientOptions));
    this.nodes = this.registry.listNodes().map((node) => ({
      config: node,
      client: createClient(node),
      active: 0
    }));
    this.nodeById = new Map(this.nodes.map((node) => [node.config.nodeId, node]));
    this.protectedStrings = [
      ...new Set(
        [
          ...config.nodes.map((node) => node.token),
          ...config.nodes.map((node) => node.endpoint),
          ...(config.auth.mode === "bearer" ? [config.auth.token] : [])
        ].filter((value) => value.length > 0)
      )
    ];
  }

  close(): void {
    this.closed = true;
    this.runtimeController.abort();
  }

  createMcpServer(): McpServer {
    const server = new McpServer(
      { name: "opencode-chatgpt-bridge", version: "0.1.0" },
      { instructions: this.config.instructions.text }
    );
    const handlers: ToolHandlerMap = {
      bridge_health: async (_args, extra) =>
        (await this.getHealth(extra.signal)) as unknown as JsonObject,
      list_projects: async (_args, extra) =>
        (await this.listProjects(extra.signal)) as unknown as JsonObject,
      ...Object.fromEntries(
        PROJECT_TOOL_NAMES.map((toolName) => [
          toolName,
          async (args: Record<string, unknown>, extra: { signal?: AbortSignal }) =>
            await this.dispatchProjectTool(toolName, args, extra.signal)
        ])
      )
    } as ToolHandlerMap;
    registerToolCatalog(server, handlers, HUB_DESCRIPTION_OVERRIDES);
    omitExperimentalToolExecution(server);
    return server;
  }

  async getHealth(signal?: AbortSignal): Promise<HubHealthResult> {
    const combined = this.combineSignals(signal);
    try {
      const probes = await runBounded(
        this.nodes.length,
        this.options.probeConcurrency,
        async (index) => {
          const state = this.nodes[index]!;
          try {
            return await this.probeNodeHealth(
              state,
              Date.now() + this.options.probeDeadlineMs,
              combined.signal
            );
          } catch {
            state.client.invalidateContract();
            return this.failedHealthProbe(state, false, false, "node_protocol");
          }
        }
      );
      const healthyNodeCount = probes.filter((node) => node.status === "ok").length;
      const degradedNodeCount = probes.filter((node) => node.status === "degraded").length;
      const unavailableNodeCount = probes.filter(
        (node) => node.status === "unavailable"
      ).length;
      const status: HubHealthResult["status"] =
        healthyNodeCount === probes.length
          ? "ok"
          : healthyNodeCount > 0
            ? "degraded"
            : "unavailable";
      const projectCount = this.registry.listProjects().length;
      const capabilities = [
        {
          id: "hub_routing",
          available: true,
          scope: "mcp_tool_semantics",
          evidence: "static_configured_route_snapshot",
          verification: "automated_hub_contract" as const
        },
        ...TOOL_CAPABILITY_IDS.map((id) => ({
          id,
          available: id === "project_registry" ? true : healthyNodeCount > 0,
          scope: "mcp_tool_semantics",
          evidence:
            id === "project_registry"
              ? "configured_project_allowlist"
              : healthyNodeCount > 0
                ? "at_least_one_node_passed_contract_and_backend_probe"
                : "no_healthy_node",
          verification: "automated_hub_contract" as const
        })),
        {
          id: NATIVE_PERMISSION_CAPABILITY_ID,
          available: healthyNodeCount > 0,
          scope: "native_permission_enforcement",
          evidence:
            healthyNodeCount > 0
              ? "at_least_one_node_passed_contract_and_backend_probe_native_permissions_remain_at_node"
              : "no_healthy_node",
          verification: "automated_hub_contract" as const
        }
      ];
      return {
        ok: true,
        mode: "hub",
        gateway: { name: "opencode-mcp-gateway-hub", version: "0.1.0" },
        authMode: this.config.auth.mode,
        status,
        nodes: probes,
        summary: {
          nodeCount: probes.length,
          healthyNodeCount,
          degradedNodeCount,
          unavailableNodeCount,
          projectCount
        },
        capabilities,
        verification: {
          automated: [
            "shared_tool_catalog_and_route_contract_tests",
            "authenticated_node_contract_and_envelope_validation_tests",
            "bounded_io_timeout_and_failure_isolation_tests"
          ],
          liveHubAcceptance: "not_claimed"
        },
        limitations: [...HUB_LIMITATIONS]
      };
    } finally {
      combined.dispose();
    }
  }

  async listProjects(signal?: AbortSignal): Promise<HubProjectsResult> {
    const combined = this.combineSignals(signal);
    try {
      const probes = await runBounded(
        this.nodes.length,
        this.options.probeConcurrency,
        async (index) => {
          const state = this.nodes[index]!;
          try {
            return await this.probeNodeProjects(
              state,
              Date.now() + this.options.probeDeadlineMs,
              combined.signal
            );
          } catch {
            state.client.invalidateContract();
            return this.failedProjectProbe(state, "offline", "node_protocol");
          }
        }
      );
      const probeByNode = new Map(probes.map((probe) => [probe.nodeId, probe]));
      const projects: HubProjectsResult["projects"] = [];
      for (const configured of this.registry.listProjects()) {
        const probe = probeByNode.get(configured.node.nodeId);
        const result = probe?.projects.get(configured.projectId);
        if (!probe || !result) {
          projects.push({
            id: configured.projectId,
            name: configured.name,
            available: false,
            nodeId: configured.node.nodeId,
            nodeName: configured.node.name,
            status: "offline",
            issue: "node_not_probed"
          });
        } else {
          projects.push({
            id: configured.projectId,
            name: configured.name,
            available: result.available,
            nodeId: configured.node.nodeId,
            nodeName: configured.node.name,
            status: result.available ? "available" : probe.status === "offline" ? "offline" : "limited",
            issue: result.issue
          });
        }
      }
      const nodes: HubProjectsResult["nodes"] = probes.map((probe) => {
        const configuredCount = this.nodeById.get(probe.nodeId)?.config.projects.length ?? 0;
        const availableCount = [...probe.projects.values()].filter(
          (project) => project.available
        ).length;
        return {
          nodeId: probe.nodeId,
          nodeName: probe.nodeName,
          status: probe.status,
          projectCount: configuredCount,
          availableProjectCount: availableCount,
          issue: probe.issue
        };
      });
      const partial =
        projects.some((project) => !project.available) ||
        nodes.some((node) => node.status !== "available");
      return {
        projects,
        partial,
        nodes,
        limitations: partial ? ["some_nodes_or_projects_are_not_available"] : []
      };
    } finally {
      combined.dispose();
    }
  }

  private async dispatchProjectTool(
    toolName: ProjectToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<JsonObject> {
    const rawProjectId = args.projectId;
    if (
      typeof rawProjectId !== "string" ||
      rawProjectId.trim().length === 0
    ) {
      throw new ToolError("VALIDATION", "projectId is required", false);
    }
    const route = this.registry.resolveProject(rawProjectId);
    if (!route) {
      throw new ToolError("SCOPE", "Unknown or disallowed projectId", false);
    }
    const state = this.nodeById.get(route.node.nodeId);
    if (!state) {
      throw new ToolError("SCOPE", "Unknown or disallowed projectId", false);
    }
    if (this.closed) {
      throw new ToolError("UPSTREAM_UNAVAILABLE", "Configured node is unavailable", false);
    }
    const release = this.acquireNode(state);
    if (!release) {
      throw new ToolError("BUSY", "Configured node is busy", true);
    }
    const combined = this.combineSignals(signal);
    const deadlineAt = Date.now() + this.options.operationDeadlineMs;
    try {
      let outcome: NodeRawToolOutcome;
      try {
        outcome = await state.client.callTool(toolName, args, {
          deadlineAt,
          signal: combined.signal
        });
      } catch (error) {
        if (error instanceof HubNodeClientError) {
          state.client.invalidateContract();
          if (error.phase === "preflight") {
            throw preflightToolError(error.category);
          }
          throw dispatchToolError(toolName, error);
        }
        throw new ToolError("UNKNOWN", "Unexpected Hub routing failure", false);
      }
      return this.consumeToolOutcome(state, toolName, args, outcome);
    } finally {
      combined.dispose();
      release();
    }
  }

  private consumeToolOutcome(
    state: NodeState,
    toolName: ProjectToolName,
    args: Record<string, unknown>,
    outcome: NodeRawToolOutcome
  ): JsonObject {
    if (outcome.kind === "tool_error") {
      if (this.serializedContainsProtected(outcome.error)) {
        throw this.malformedOutcomeError(state, toolName);
      }
      const code = outcome.error.code;
      if (!TOOL_ERROR_CODES.has(code as ToolErrorCode)) {
        throw this.malformedOutcomeError(state, toolName);
      }
      throw new ToolError(code as ToolErrorCode, outcome.error.message, outcome.error.retryable);
    }
    const schema = FORWARDED_TOOL_RESULT_SCHEMAS[toolName];
    const parsed = schema.safeParse(outcome.structuredContent);
    if (!parsed.success) throw this.malformedOutcomeError(state, toolName);
    const data = parsed.data as Record<string, unknown>;
    try {
      this.assertResultBinding(toolName, data, args);
    } catch {
      throw this.malformedOutcomeError(state, toolName);
    }
    if (this.serializedContainsProtected(data)) {
      throw this.malformedOutcomeError(state, toolName);
    }
    return data as JsonObject;
  }

  private malformedOutcomeError(
    state: NodeState,
    toolName: ProjectToolName
  ): ToolError {
    state.client.invalidateContract();
    if (WRITE_TOOL_NAMES.has(toolName)) {
      const reconcile =
        toolName === "opencode_create_session" || toolName === "opencode_send_message";
      return new ToolError(
        "TIMEOUT_OR_UNKNOWN",
        reconcile
          ? "Node request outcome is unknown; reconcile using the same projectId and requestId before retrying."
          : "Node request outcome is unknown; inspect the session state before retrying.",
        false
      );
    }
    return new ToolError("PROTOCOL", "Configured node returned an invalid response", false);
  }

  private assertResultBinding(
    toolName: ProjectToolName,
    data: Record<string, unknown>,
    args: Record<string, unknown>
  ): void {
    const expectedProjectId = args.projectId;
    if (typeof expectedProjectId !== "string") {
      throw new Error("Missing projectId");
    }
    requireStringEqual(data.projectId, expectedProjectId, "projectId");
    switch (toolName) {
      case "opencode_list_sessions": {
        const sessions = data.sessions;
        if (!Array.isArray(sessions)) throw new Error("Missing sessions");
        for (const session of sessions) {
          requireStringEqual(
            requireRecord(session, "session").projectId,
            expectedProjectId,
            "session.projectId"
          );
        }
        break;
      }
      case "opencode_get_session": {
        const session = requireRecord(data.session, "session");
        requireStringEqual(session.projectId, expectedProjectId, "session.projectId");
        requireStringEqual(session.sessionId, args.sessionId, "session.sessionId");
        break;
      }
      case "opencode_create_session": {
        const session = requireRecord(data.session, "session");
        requireStringEqual(data.requestId, args.requestId, "requestId");
        requireStringEqual(session.projectId, expectedProjectId, "session.projectId");
        break;
      }
      case "opencode_send_message":
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        requireStringEqual(data.requestId, args.requestId, "requestId");
        break;
      case "opencode_get_session_status": {
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        const targetMessageId = optionalStringArg(args, "messageId");
        requireStringEqual(data.targetMessageId, targetMessageId, "targetMessageId");
        const evidence = requireRecord(data.evidence, "evidence");
        requireStringEqual(
          evidence.targetMessageId,
          targetMessageId,
          "evidence.targetMessageId"
        );
        break;
      }
      case "opencode_get_messages":
      case "opencode_abort":
      case "opencode_list_permissions":
      case "opencode_list_forms":
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        break;
      case "opencode_capabilities":
        break;
      case "opencode_set_model": {
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        const returnedModel = requireRecord(data.model, "model");
        const inputModel = requireRecord(args.model, "input model");
        requireStringEqual(returnedModel.providerID, inputModel.providerID, "model.providerID");
        requireStringEqual(returnedModel.id, inputModel.id, "model.id");
        if (typeof inputModel.variant === "string") {
          requireStringEqual(returnedModel.variant, inputModel.variant, "model.variant");
        }
        break;
      }
      case "opencode_set_agent": {
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        const returnedAgent = requireRecord(data.agent, "agent");
        requireStringEqual(returnedAgent.id, args.agent, "agent.id");
        break;
      }
      case "opencode_get_diff":
        requireStringEqual(data.sessionId, args.sessionId, "sessionId");
        requireStringEqual(data.fromMessageId, args.from, "fromMessageId");
        requireStringEqual(data.toMessageId, optionalStringArg(args, "to"), "toMessageId");
        if (args.context === undefined) {
          if (data.context !== null) throw new Error("context mismatch");
        } else if (data.context !== args.context) {
          throw new Error("context mismatch");
        }
        break;
      case "opencode_read_file":
        break;
      case "opencode_find_files":
        if (args.type === undefined) {
          if (data.type !== null) throw new Error("type mismatch");
        } else if (data.type !== args.type) {
          throw new Error("type mismatch");
        }
        break;
      case "opencode_vcs_status":
        break;
    }
  }

  private async probeNodeHealth(
    state: NodeState,
    deadlineAt: number,
    signal: AbortSignal
  ): Promise<NodeHealthProbe> {
    if (this.closed) {
      return this.failedHealthProbe(state, false, false, "node_cancelled");
    }
    const release = this.acquireNode(state);
    if (!release) {
      return this.failedHealthProbe(state, false, false, "node_busy");
    }
    let reachable = false;
    let authenticated = false;
    let compatible = false;
    let version: string | null = null;
    try {
      let handshake;
      try {
        handshake = await state.client.verifyContract(deadlineAt, signal, true);
      } catch (error) {
        if (error instanceof HubNodeClientError) {
          return {
            nodeId: state.config.nodeId,
            nodeName: state.config.name,
            status: "unavailable",
            reachable: error.reachable,
            authenticated: error.authenticated,
            compatible: false,
            version: null,
            backend: null,
            projectCount: state.config.projects.length,
            failureCategory: categoryFailure(error.category)
          };
        }
        return this.failedHealthProbe(state, false, false, "node_protocol");
      }
      reachable = true;
      authenticated = true;
      compatible = true;
      version = handshake.gatewayVersion;

      let outcome: NodeRawToolOutcome;
      try {
        outcome = await state.client.callVerifiedTool(
          "bridge_health",
          {},
          { deadlineAt, signal }
        );
      } catch (error) {
        state.client.invalidateContract();
        if (error instanceof HubNodeClientError) {
          return {
            nodeId: state.config.nodeId,
            nodeName: state.config.name,
            status: "degraded",
            reachable,
            authenticated,
            compatible,
            version,
            backend: null,
            projectCount: state.config.projects.length,
            failureCategory: categoryFailure(error.category)
          };
        }
        return this.failedHealthProbe(state, true, true, "node_protocol", version);
      }
      if (outcome.kind === "tool_error") {
        state.client.invalidateContract();
        return {
          nodeId: state.config.nodeId,
          nodeName: state.config.name,
          status: "degraded",
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          projectCount: state.config.projects.length,
          failureCategory: "node_health_error"
        };
      }
      if (this.serializedContainsProtected(outcome.structuredContent)) {
        state.client.invalidateContract();
        return {
          nodeId: state.config.nodeId,
          nodeName: state.config.name,
          status: "degraded",
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          projectCount: state.config.projects.length,
          failureCategory: "node_protocol"
        };
      }
      const parsed = nodeHealthResultSchema.safeParse(outcome.structuredContent);
      if (!parsed.success) {
        state.client.invalidateContract();
        return {
          nodeId: state.config.nodeId,
          nodeName: state.config.name,
          status: "degraded",
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          projectCount: state.config.projects.length,
          failureCategory: "node_protocol"
        };
      }
      const backend = {
        available: parsed.data.backend.available,
        compatible: parsed.data.backend.compatible,
        version: parsed.data.backend.version ?? null
      };
      const healthy = backend.available && backend.compatible;
      return {
        nodeId: state.config.nodeId,
        nodeName: state.config.name,
        status: healthy ? "ok" : "degraded",
        reachable,
        authenticated,
        compatible,
        version,
        backend,
        projectCount: state.config.projects.length,
        failureCategory: healthy
          ? null
          : !backend.available
            ? "backend_unavailable"
            : "backend_incompatible"
      };
    } finally {
      release();
    }
  }

  private failedHealthProbe(
    state: NodeState,
    reachable: boolean,
    authenticated: boolean,
    failureCategory: string,
    version: string | null = null
  ): NodeHealthProbe {
    return {
      nodeId: state.config.nodeId,
      nodeName: state.config.name,
      status: reachable && authenticated ? "degraded" : "unavailable",
      reachable,
      authenticated,
      compatible: version !== null,
      version,
      backend: null,
      projectCount: state.config.projects.length,
      failureCategory
    };
  }

  private async probeNodeProjects(
    state: NodeState,
    deadlineAt: number,
    signal: AbortSignal
  ): Promise<NodeProjectProbe> {
    if (this.closed) {
      return this.failedProjectProbe(state, "offline", "node_cancelled");
    }
    const release = this.acquireNode(state);
    if (!release) {
      return this.failedProjectProbe(state, "offline", "node_busy");
    }
    try {
      try {
        await state.client.verifyContract(deadlineAt, signal, true);
      } catch (error) {
        if (error instanceof HubNodeClientError) {
          return this.failedProjectProbe(
            state,
            "offline",
            categoryFailure(error.category)
          );
        }
        return this.failedProjectProbe(state, "offline", "node_protocol");
      }
      let outcome: NodeRawToolOutcome;
      try {
        outcome = await state.client.callVerifiedTool(
          "list_projects",
          {},
          { deadlineAt, signal }
        );
      } catch (error) {
        state.client.invalidateContract();
        if (error instanceof HubNodeClientError) {
          return this.failedProjectProbe(
            state,
            "limited",
            categoryFailure(error.category)
          );
        }
        return this.failedProjectProbe(state, "limited", "node_protocol");
      }
      if (outcome.kind === "tool_error") {
        state.client.invalidateContract();
        return this.failedProjectProbe(state, "limited", "node_project_list_error");
      }
      if (this.serializedContainsProtected(outcome.structuredContent)) {
        state.client.invalidateContract();
        return this.failedProjectProbe(state, "limited", "project_list_invalid");
      }
      const parsed = nodeListProjectsResultSchema.safeParse(outcome.structuredContent);
      if (!parsed.success) {
        state.client.invalidateContract();
        return this.failedProjectProbe(state, "limited", "project_list_invalid");
      }
      const counts = new Map<string, number>();
      for (const entry of parsed.data.projects) {
        counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
      }
      if ([...counts.values()].some((count) => count > 1)) {
        state.client.invalidateContract();
        return this.failedProjectProbe(state, "limited", "duplicate_project_entry");
      }
      const projectResults = new Map<string, { available: boolean; issue: string | null }>();
      let allAvailable = true;
      let firstIssue: string | null = null;
      for (const project of state.config.projects) {
        const entry = parsed.data.projects.find((item) => item.id === project.projectId);
        if (!entry) {
          projectResults.set(project.projectId, {
            available: false,
            issue: "project_missing"
          });
          allAvailable = false;
          firstIssue ??= "project_missing";
        } else if (!entry.available) {
          projectResults.set(project.projectId, {
            available: false,
            issue: "project_unavailable"
          });
          allAvailable = false;
          firstIssue ??= "project_unavailable";
        } else {
          projectResults.set(project.projectId, { available: true, issue: null });
        }
      }
      return {
        nodeId: state.config.nodeId,
        nodeName: state.config.name,
        status: allAvailable ? "available" : "limited",
        issue: firstIssue,
        projects: projectResults
      };
    } finally {
      release();
    }
  }

  private failedProjectProbe(
    state: NodeState,
    status: "limited" | "offline",
    issue: string
  ): NodeProjectProbe {
    const projects = new Map<string, { available: boolean; issue: string | null }>();
    for (const project of state.config.projects) {
      projects.set(project.projectId, { available: false, issue });
    }
    return {
      nodeId: state.config.nodeId,
      nodeName: state.config.name,
      status,
      issue,
      projects
    };
  }

  private acquireNode(state: NodeState): (() => void) | null {
    if (this.closed) return null;
    if (this.totalActive >= this.options.totalConcurrency) return null;
    if (state.active >= this.options.perNodeConcurrency) return null;
    this.totalActive += 1;
    state.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.active -= 1;
      this.totalActive -= 1;
    };
  }

  private combineSignals(external?: AbortSignal): {
    signal: AbortSignal;
    dispose: () => void;
  } {
    const controller = new AbortController();
    const abort = (): void => {
      if (!controller.signal.aborted) controller.abort();
    };
    if (this.runtimeController.signal.aborted) abort();
    if (external?.aborted) abort();
    const onRuntimeAbort = (): void => abort();
    const onExternalAbort = (): void => abort();
    this.runtimeController.signal.addEventListener("abort", onRuntimeAbort, { once: true });
    external?.addEventListener("abort", onExternalAbort, { once: true });
    return {
      signal: controller.signal,
      dispose: () => {
        this.runtimeController.signal.removeEventListener("abort", onRuntimeAbort);
        external?.removeEventListener("abort", onExternalAbort);
      }
    };
  }

  private serializedContainsProtected(value: unknown): boolean {
    let serialized: string;
    try {
      const result = JSON.stringify(value);
      if (typeof result !== "string") return true;
      serialized = result;
    } catch {
      return true;
    }
    for (const protectedValue of this.protectedStrings) {
      if (serialized.includes(protectedValue)) return true;
    }
    return false;
  }
}


