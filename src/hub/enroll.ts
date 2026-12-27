import { randomBytes } from "node:crypto";
import { parseGatewayConfigObject, validateLoopbackBackendUrl } from "../config/gateway.js";
import { UserError } from "../errors.js";
import { isLoopbackHostname } from "../security/loopback.js";
import { validateProjects } from "../security/projects.js";
import {
  parseHubConfigObject,
  validateHubConfigValue,
  type HubNodeConfig,
  type HubProjectAllowlistEntry
} from "./config.js";

export type NodeProjectEnrollmentInput = {
  id: string;
  name: string;
  directory: string;
  allowAllSessions?: boolean;
  readDenyPatterns?: string[];
};

export type NodeEnrollmentInput = {
  projects: NodeProjectEnrollmentInput[];
  opencodeBaseUrl?: string;
  host?: string;
  port?: number;
  allowedHosts?: string[];
};

export type HubNodeEnrollmentInput = {
  nodeId: string;
  name: string;
  endpoint: string;
  token: string;
  projects: HubProjectAllowlistEntry[];
};

function normalizedNodeMatches(existing: HubNodeConfig, candidate: HubNodeConfig): boolean {
  return (
    existing.nodeId === candidate.nodeId &&
    existing.name === candidate.name &&
    existing.endpoint === candidate.endpoint &&
    existing.token === candidate.token &&
    existing.projects.length === candidate.projects.length &&
    existing.projects.every(
      (project, index) =>
        project.projectId === candidate.projects[index]?.projectId &&
        project.name === candidate.projects[index]?.name
    )
  );
}

export function buildNodeConfigObject(
  input: NodeEnrollmentInput
): Record<string, unknown> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHostname(host)) {
    throw new UserError("Node server.host must be a literal loopback address");
  }
  const port = input.port ?? 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError("Node server.port must be between 1 and 65535");
  }
  const allowedHosts = [
    ...new Set(
      (input.allowedHosts ?? ["127.0.0.1", "localhost"]).map((value) =>
        value.trim().toLowerCase()
      )
    )
  ];
  if (
    allowedHosts.length === 0 ||
    allowedHosts.some(
      (value) =>
        value.length === 0 ||
        value.length > 255 ||
        /[\s\u0000-\u001f\u007f]/.test(value)
    )
  ) {
    throw new UserError("Node server.allowedHosts contains an invalid host");
  }
  const baseUrl = validateLoopbackBackendUrl(
    input.opencodeBaseUrl ?? "http://127.0.0.1:4096"
  );
  const projects = validateProjects(input.projects);
  const raw = {
    server: {
      host,
      port,
      allowedHosts
    },
    opencode: { baseUrl },
    auth: {
      mode: "bearer",
      token: randomBytes(32).toString("hex")
    },
    projects
  };
  parseGatewayConfigObject(raw);
  return raw;
}

export function addHubNode(
  configValue: unknown,
  enrollment: HubNodeEnrollmentInput
): { changed: boolean; value: Record<string, unknown> } {
  const current = parseHubConfigObject(configValue);
  const candidateNode: HubNodeConfig = {
    nodeId: enrollment.nodeId,
    name: enrollment.name,
    endpoint: enrollment.endpoint,
    token: enrollment.token,
    projects: enrollment.projects
  };
  const existingIndex = current.nodes.findIndex(
    (node) => node.nodeId === enrollment.nodeId
  );
  if (existingIndex >= 0) {
    const currentValidated = validateHubConfigValue(current);
    const next = {
      ...current,
      nodes: current.nodes.map((node, index) =>
        index === existingIndex ? candidateNode : node
      )
    };
    const validatedNext = validateHubConfigValue(next);
    const normalizedCandidate = validatedNext.nodes[existingIndex];
    const normalizedExisting = currentValidated.nodes[existingIndex];
    if (
      normalizedCandidate &&
      normalizedExisting &&
      normalizedNodeMatches(normalizedExisting, normalizedCandidate)
    ) {
      return { changed: false, value: current as Record<string, unknown> };
    }
    throw new UserError(
      `Node ${enrollment.nodeId} already exists with different settings; remove it explicitly before re-enrolling`
    );
  }
  const next = { ...current, nodes: [...current.nodes, candidateNode] };
  validateHubConfigValue(next);
  return {
    changed: true,
    value: parseHubConfigObject(next) as Record<string, unknown>
  };
}

export function removeHubNode(
  configValue: unknown,
  nodeId: string
): { changed: boolean; value: Record<string, unknown> } {
  const current = parseHubConfigObject(configValue);
  const exists = current.nodes.some((node) => node.nodeId === nodeId);
  if (!exists) {
    return { changed: false, value: current as Record<string, unknown> };
  }
  const remaining = current.nodes.filter((node) => node.nodeId !== nodeId);
  if (remaining.length === 0) {
    throw new UserError(
      "Refusing to remove the last Hub node; configure or decommission the Hub explicitly"
    );
  }
  const next = { ...current, nodes: remaining };
  validateHubConfigValue(next);
  return {
    changed: true,
    value: parseHubConfigObject(next) as Record<string, unknown>
  };
}
