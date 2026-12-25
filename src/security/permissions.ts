import { UserError } from "../errors.js";

export type PermissionEffect = "allow" | "deny" | "ask";

export type PermissionRule = {
  action: string;
  resource: string;
  effect: PermissionEffect;
};

export const DEFAULT_DENY_ALL_RULE: PermissionRule = {
  action: "*",
  resource: "*",
  effect: "deny"
};

const MAX_OPERATOR_RULES = 50;
const MAX_RULE_FIELD_LENGTH = 200;

function validateRule(value: unknown, index: number): PermissionRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UserError(`Project permission rule ${index} must be an object`);
  }
  const rule = value as { action?: unknown; resource?: unknown; effect?: unknown };
  if (typeof rule.action !== "string" || typeof rule.resource !== "string") {
    throw new UserError(`Project permission rule ${index} needs string action and resource`);
  }
  const action = rule.action.trim();
  const resource = rule.resource.trim();
  if (
    action.length === 0 ||
    resource.length === 0 ||
    action.length > MAX_RULE_FIELD_LENGTH ||
    resource.length > MAX_RULE_FIELD_LENGTH ||
    /[\0\r\n]/.test(action) ||
    /[\0\r\n]/.test(resource)
  ) {
    throw new UserError(`Project permission rule ${index} has invalid action or resource`);
  }
  if (rule.effect !== "allow" && rule.effect !== "deny" && rule.effect !== "ask") {
    throw new UserError(`Project permission rule ${index} has invalid effect`);
  }
  if (rule.effect === "allow" && action === "*") {
    throw new UserError(
      `Project permission rule ${index} cannot allow wildcard action "*"; list specific actions`
    );
  }
  return { action, resource, effect: rule.effect };
}

export function validateConfiguredPermissionRules(input: unknown): PermissionRule[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    throw new UserError("Project permissions must be an array of permission rules");
  }
  if (input.length > MAX_OPERATOR_RULES) {
    throw new UserError(`Project permissions may contain at most ${MAX_OPERATOR_RULES} rules`);
  }
  return input.map((rule, index) => validateRule(rule, index));
}

export function effectivePermissionPolicy(project: {
  permissions?: PermissionRule[];
}): PermissionRule[] {
  return [
    { ...DEFAULT_DENY_ALL_RULE },
    ...(project.permissions ?? []).map((rule) => ({ ...rule }))
  ];
}

export function permissionPoliciesEqual(
  left: readonly PermissionRule[] | undefined,
  right: readonly PermissionRule[]
): boolean {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  return left.every((rule, index) => {
    const expected = right[index];
    return (
      expected !== undefined &&
      rule.action === expected.action &&
      rule.resource === expected.resource &&
      rule.effect === expected.effect
    );
  });
}
