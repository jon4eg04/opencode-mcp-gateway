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
import {
  assertNoHubNodePortConflict,
  type HubConfig,
  type HubNodeConfig
} from "./config.js";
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

const MUTATION_DEPENDENT_CAPABILITIES = new Set<string>([
  "session_list_get_create",
  "session_send_message_async",
  "session_abort",
  "session_switch_model_agent"
]);

type NodeProjectProbe = {
  nodeId: string;
  nodeName: string;
  status: "available" | "limited" | "offline";
  issue: string | null;
  projects: Map<string, { available: boolean; issue: string | null }>;
};

type NodeProbe = {
  state: NodeState;
  health: NodeHealthProbe;
  projectStatus: "available" | "limited" | "offline";
  projectIssue: string | null;
  projects: Map<string, { available: boolean; issue: string | null }>;
};

export type HubHealthResult = {
  ok: true;
  mode: "hub";
  readOnly: boolean;
  mutationToolsEnabled: boolean;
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

export type HubStatusResult = {
  health: HubHealthResult;
  projects: HubProjectsResult;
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
    this.config = { ...config, readOnly: config.readOnly !== false };
    this.registry = new HubRouteRegistry(config.nodes);
    assertNoHubNodePortConflict(this.registry.listNodes(), config.server.port);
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
    const modeNote = this.config.readOnly
      ? "\n\nHub runtime mode: readOnly=true (staging); the five mutation tools are rejected before node dispatch."
      : "\n\nHub runtime mode: readOnly=false (explicit writable); node-side scope, native permissions, locks and idempotency still apply.";
    const baseInstructions = this.config.instructions.text;
    const instructions =
      Buffer.byteLength(baseInstructions + modeNote, "utf8") <= 16 * 1024
        ? baseInstructions + modeNote
        : baseInstructions;
    const server = new McpServer(
      { name: "opencode-chatgpt-bridge", version: "0.1.0" },
      { instructions }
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

  async getStatus(signal?: AbortSignal): Promise<HubStatusResult> {
    const combined = this.combineSignals(signal);
    try {
      const probes = await runBounded(
        this.nodes.length,
        this.options.probeConcurrency,
        async (index) => {
          const state = this.nodes[index]!;
          try {
            return await this.probeNode(
              state,
              Date.now() + this.options.probeDeadlineMs,
              combined.signal
            );
          } catch {
            state.client.invalidateContract();
            return this.failedProbe(state, {
              reachable: false,
              authenticated: false,
              compatible: false,
              version: null,
              backend: null,
              healthStatus: "unavailable",
              healthFailure: "node_protocol",
              projectStatus: "offline",
              projectIssue: "node_protocol"
            });
          }
        }
      );
      const result = {
        health: this.buildHealthResult(probes),
        projects: this.buildProjectsResult(probes)
      };
      if (this.containsProtectedData(result)) {
        throw new ToolError(
          "PROTOCOL",
          "Hub result contained a protected value",
          false
        );
      }
      return result;
    } finally {
      combined.dispose();
    }
  }

  async getHealth(signal?: AbortSignal): Promise<HubHealthResult> {
    return (await this.getStatus(signal)).health;
  }

  async listProjects(signal?: AbortSignal): Promise<HubProjectsResult> {
    return (await this.getStatus(signal)).projects;
  }

  private buildHealthResult(probes: NodeProbe[]): HubHealthResult {
    const nodes = probes.map((probe) => probe.health);
    const healthyNodeCount = nodes.filter((node) => node.status === "ok").length;
    const degradedNodeCount = nodes.filter((node) => node.status === "degraded").length;
    const unavailableNodeCount = nodes.filter(
      (node) => node.status === "unavailable"
    ).length;
    const status: HubHealthResult["status"] =
      healthyNodeCount === nodes.length
        ? "ok"
        : healthyNodeCount > 0
          ? "degraded"
          : "unavailable";
    const projectCount = this.registry.listProjects().length;
    const capabilities: HubHealthResult["capabilities"] = [
      {
        id: "hub_routing",
        available: true,
        scope: "mcp_tool_semantics",
        evidence: "static_configured_route_snapshot",
        verification: "automated_hub_contract"
      },
      ...TOOL_CAPABILITY_IDS.map((id) => {
        const readOnlyBlocked =
          this.config.readOnly && MUTATION_DEPENDENT_CAPABILITIES.has(id);
        const available =
          id === "project_registry"
            ? true
            : !readOnlyBlocked && healthyNodeCount > 0;
        const evidence = readOnlyBlocked
          ? "disabled_by_hub_read_only_staging_mode"
          : id === "project_registry"
            ? "configured_project_allowlist"
            : healthyNodeCount > 0
              ? "at_least_one_node_passed_contract_and_backend_and_project_probe"
              : "no_healthy_node";
        return {
          id,
          available,
          scope: "mcp_tool_semantics",
          evidence,
          verification: "automated_hub_contract" as const
        };
      }),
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
      readOnly: this.config.readOnly,
      mutationToolsEnabled: !this.config.readOnly,
      gateway: { name: "opencode-mcp-gateway-hub", version: "0.1.0" },
      authMode: this.config.auth.mode,
      status,
      nodes,
      summary: {
        nodeCount: nodes.length,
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
  }

  private buildProjectsResult(probes: NodeProbe[]): HubProjectsResult {
    const probeByNode = new Map(
      probes.map((probe) => [probe.state.config.nodeId, probe])
    );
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
          status: result.available
            ? "available"
            : probe.projectStatus === "offline"
              ? "offline"
              : "limited",
          issue: result.issue
        });
      }
    }
    const nodes: HubProjectsResult["nodes"] = probes.map((probe) => ({
      nodeId: probe.state.config.nodeId,
      nodeName: probe.state.config.name,
      status: probe.projectStatus,
      projectCount: probe.state.config.projects.length,
      availableProjectCount: [...probe.projects.values()].filter(
        (project) => project.available
      ).length,
      issue: probe.projectIssue
    }));
    const partial =
      projects.some((project) => !project.available) ||
      nodes.some((node) => node.status !== "available");
    return {
      projects,
      partial,
      nodes,
      limitations: partial ? ["some_nodes_or_projects_are_not_available"] : []
    };
  }

  private async dispatchProjectTool(
    toolName: ProjectToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<JsonObject> {
    if (this.config.readOnly && WRITE_TOOL_NAMES.has(toolName)) {
      throw new ToolError(
        "UNSUPPORTED",
        "Hub is configured read-only for staging; mutation tools are disabled before node dispatch until an explicit writable cutover.",
        false
      );
    }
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
      if (this.containsProtectedData(outcome.error)) {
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
    if (this.containsProtectedData(data)) {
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

  private async probeNode(
    state: NodeState,
    deadlineAt: number,
    signal: AbortSignal
  ): Promise<NodeProbe> {
    if (this.closed) {
      return this.failedProbe(state, {
        reachable: false,
        authenticated: false,
        compatible: false,
        version: null,
        backend: null,
        healthStatus: "unavailable",
        healthFailure: "node_cancelled",
        projectStatus: "offline",
        projectIssue: "node_cancelled"
      });
    }
    const release = this.acquireNode(state);
    if (!release) {
      return this.failedProbe(state, {
        reachable: false,
        authenticated: false,
        compatible: false,
        version: null,
        backend: null,
        healthStatus: "unavailable",
        healthFailure: "node_busy",
        projectStatus: "offline",
        projectIssue: "node_busy"
      });
    }
    try {
      let handshake;
      try {
        handshake = await state.client.verifyContract(deadlineAt, signal, true);
      } catch (error) {
        state.client.invalidateContract();
        if (error instanceof HubNodeClientError) {
          const issue = categoryFailure(error.category);
          return this.failedProbe(state, {
            reachable: error.reachable,
            authenticated: error.authenticated,
            compatible: false,
            version: null,
            backend: null,
            healthStatus: "unavailable",
            healthFailure: issue,
            projectStatus: "offline",
            projectIssue: issue
          });
        }
        return this.failedProbe(state, {
          reachable: false,
          authenticated: false,
          compatible: false,
          version: null,
          backend: null,
          healthStatus: "unavailable",
          healthFailure: "node_protocol",
          projectStatus: "offline",
          projectIssue: "node_protocol"
        });
      }
      const reachable = true;
      const authenticated = true;
      const compatible = true;
      const version = handshake.gatewayVersion;

      let healthOutcome: NodeRawToolOutcome;
      try {
        healthOutcome = await state.client.callVerifiedTool(
          "bridge_health",
          {},
          { deadlineAt, signal }
        );
      } catch (error) {
        state.client.invalidateContract();
        const issue =
          error instanceof HubNodeClientError
            ? categoryFailure(error.category)
            : "node_protocol";
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          healthStatus: "degraded",
          healthFailure: issue,
          projectStatus: "limited",
          projectIssue: issue
        });
      }
      if (healthOutcome.kind === "tool_error") {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          healthStatus: "degraded",
          healthFailure: "node_health_error",
          projectStatus: "limited",
          projectIssue: "node_health_error"
        });
      }
      if (this.containsProtectedData(healthOutcome.structuredContent)) {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          healthStatus: "degraded",
          healthFailure: "node_protocol",
          projectStatus: "limited",
          projectIssue: "node_protocol"
        });
      }
      const parsedHealth = nodeHealthResultSchema.safeParse(
        healthOutcome.structuredContent
      );
      if (!parsedHealth.success) {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend: null,
          healthStatus: "degraded",
          healthFailure: "node_protocol",
          projectStatus: "limited",
          projectIssue: "node_protocol"
        });
      }
      const backend = {
        available: parsedHealth.data.backend.available,
        compatible: parsedHealth.data.backend.compatible,
        version: parsedHealth.data.backend.version ?? null
      };
      if (!backend.available || !backend.compatible) {
        const issue = !backend.available
          ? "backend_unavailable"
          : "backend_incompatible";
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: issue,
          projectStatus: "limited",
          projectIssue: issue
        });
      }

      let projectsOutcome: NodeRawToolOutcome;
      try {
        projectsOutcome = await state.client.callVerifiedTool(
          "list_projects",
          {},
          { deadlineAt, signal }
        );
      } catch (error) {
        state.client.invalidateContract();
        const issue =
          error instanceof HubNodeClientError
            ? categoryFailure(error.category)
            : "node_protocol";
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: issue,
          projectStatus: "limited",
          projectIssue: issue
        });
      }
      if (projectsOutcome.kind === "tool_error") {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: "node_project_list_error",
          projectStatus: "limited",
          projectIssue: "node_project_list_error"
        });
      }
      if (this.containsProtectedData(projectsOutcome.structuredContent)) {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: "project_list_invalid",
          projectStatus: "limited",
          projectIssue: "project_list_invalid"
        });
      }
      const parsedProjects = nodeListProjectsResultSchema.safeParse(
        projectsOutcome.structuredContent
      );
      if (!parsedProjects.success) {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: "project_list_invalid",
          projectStatus: "limited",
          projectIssue: "project_list_invalid"
        });
      }
      const counts = new Map<string, number>();
      for (const entry of parsedProjects.data.projects) {
        counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
      }
      if ([...counts.values()].some((count) => count > 1)) {
        state.client.invalidateContract();
        return this.failedProbe(state, {
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          healthStatus: "degraded",
          healthFailure: "duplicate_project_entry",
          projectStatus: "limited",
          projectIssue: "duplicate_project_entry"
        });
      }
      const projectResults = new Map<string, { available: boolean; issue: string | null }>();
      let allAvailable = true;
      let firstIssue: string | null = null;
      for (const project of state.config.projects) {
        const entry = parsedProjects.data.projects.find(
          (item) => item.id === project.projectId
        );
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
        state,
        health: {
          nodeId: state.config.nodeId,
          nodeName: state.config.name,
          status: allAvailable ? "ok" : "degraded",
          reachable,
          authenticated,
          compatible,
          version,
          backend,
          projectCount: state.config.projects.length,
          failureCategory: allAvailable ? null : firstIssue
        },
        projectStatus: allAvailable ? "available" : "limited",
        projectIssue: firstIssue,
        projects: projectResults
      };
    } finally {
      release();
    }
  }

  private failedProbe(
    state: NodeState,
    fields: {
      reachable: boolean;
      authenticated: boolean;
      compatible: boolean;
      version: string | null;
      backend: NodeHealthProbe["backend"];
      healthStatus: NodeHealthProbe["status"];
      healthFailure: string | null;
      projectStatus: "available" | "limited" | "offline";
      projectIssue: string | null;
    }
  ): NodeProbe {
    const projects = new Map<string, { available: boolean; issue: string | null }>();
    for (const project of state.config.projects) {
      projects.set(project.projectId, {
        available: false,
        issue: fields.projectIssue
      });
    }
    return {
      state,
      health: {
        nodeId: state.config.nodeId,
        nodeName: state.config.name,
        status: fields.healthStatus,
        reachable: fields.reachable,
        authenticated: fields.authenticated,
        compatible: fields.compatible,
        version: fields.version,
        backend: fields.backend,
        projectCount: state.config.projects.length,
        failureCategory: fields.healthFailure
      },
      projectStatus: fields.projectStatus,
      projectIssue: fields.projectIssue,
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

  private containsProtectedData(value: unknown): boolean {
    const variants = [
      ...new Set(
        this.protectedStrings.flatMap((secret) => {
          const encoded = JSON.stringify(secret);
          const serializedForm =
            typeof encoded === "string" ? encoded.slice(1, -1) : secret;
          return serializedForm !== secret ? [secret, serializedForm] : [secret];
        })
      )
    ];
    const seen = new WeakSet<object>();
    const visit = (current: unknown, depth: number): boolean => {
      if (depth > 64) return true;
      if (typeof current === "string") {
        return variants.some((variant) => current.includes(variant));
      }
      if (current === null || typeof current !== "object") return false;
      if (seen.has(current)) return false;
      seen.add(current);
      if (Array.isArray(current)) {
        return current.some((entry) => visit(entry, depth + 1));
      }
      for (const [key, entry] of Object.entries(current)) {
        if (variants.some((variant) => key.includes(variant))) return true;
        if (visit(entry, depth + 1)) return true;
      }
      return false;
    };
    try {
      return visit(value, 0);
    } catch {
      return true;
    }
  }
}


