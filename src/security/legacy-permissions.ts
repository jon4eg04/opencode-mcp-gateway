import { UserError } from "../errors.js";

export type LegacyPermissionEffect = "allow" | "deny" | "ask";

export type LegacyPermissionRule = {
  action: string;
  resource: string;
  effect: LegacyPermissionEffect;
};

export const LEGACY_DENY_ALL_RULE: LegacyPermissionRule = {
  action: "*",
  resource: "*",
  effect: "deny"
};

const MAX_LEGACY_OPERATOR_RULES = 50;
const MAX_LEGACY_RULE_FIELD_LENGTH = 200;

function validateLegacyRule(value: unknown, index: number): LegacyPermissionRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UserError(`Legacy project permission rule ${index} must be an object`);
  }
  const rule = value as { action?: unknown; resource?: unknown; effect?: unknown };
  if (typeof rule.action !== "string" || typeof rule.resource !== "string") {
    throw new UserError(`Legacy project permission rule ${index} needs string action and resource`);
  }
  const action = rule.action.trim();
  const resource = rule.resource.trim();
  if (
    action.length === 0 ||
    resource.length === 0 ||
    action.length > MAX_LEGACY_RULE_FIELD_LENGTH ||
    resource.length > MAX_LEGACY_RULE_FIELD_LENGTH ||
    /[\0\r\n]/.test(action) ||
    /[\0\r\n]/.test(resource)
  ) {
    throw new UserError(`Legacy project permission rule ${index} has invalid action or resource`);
  }
  if (rule.effect !== "allow" && rule.effect !== "deny" && rule.effect !== "ask") {
    throw new UserError(`Legacy project permission rule ${index} has invalid effect`);
  }
  if (rule.effect === "allow" && action === "*") {
    throw new UserError(
      `Legacy project permission rule ${index} cannot allow wildcard action "*"; list specific actions`
    );
  }
  return { action, resource, effect: rule.effect };
}

/** Validates only the retired Gateway permissions config for explicit migration. */
export function validateLegacyProjectPermissions(
  input: unknown
): LegacyPermissionRule[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    throw new UserError("Legacy project permissions must be an array of permission rules");
  }
  if (input.length > MAX_LEGACY_OPERATOR_RULES) {
    throw new UserError(
      `Legacy project permissions may contain at most ${MAX_LEGACY_OPERATOR_RULES} rules`
    );
  }
  return input.map((rule, index) => validateLegacyRule(rule, index));
}

/** The retired Gateway policy was always the deny-all baseline followed by configured rules. */
export function legacyEffectivePolicy(
  permissions: readonly LegacyPermissionRule[] | undefined
): LegacyPermissionRule[] {
  return [
    { ...LEGACY_DENY_ALL_RULE },
    ...(permissions ?? []).map((rule) => ({ ...rule }))
  ];
}

const LEGACY_ACTION_ALIASES: Readonly<Record<string, string>> = {
  bash: "shell",
  write: "edit",
  patch: "edit",
  apply_patch: "edit",
  task: "subagent",
  experimental_image_generate: "generate_image",
  experimental_video_generate: "generate_video"
};

/** Normalizes only known legacy action renames for migration matching. */
export function normalizeLegacyPermissionAction(action: string): string {
  return LEGACY_ACTION_ALIASES[action] ?? action;
}

/**
 * Returns the exact prefix length created by the retired Gateway policy, or null when the
 * session rules cannot be identified unambiguously. Any trailing rules (e.g. appended by
 * plugins after session creation) are outside the returned prefix and must be preserved.
 */
export function legacyPolicyPrefixLength(
  current: readonly LegacyPermissionRule[] | undefined,
  configured: readonly LegacyPermissionRule[] | undefined
): number | null {
  if (!Array.isArray(current)) return null;
  const expected = legacyEffectivePolicy(configured);
  if (current.length < expected.length) return null;
  for (let index = 0; index < expected.length; index += 1) {
    const actualRule = current[index];
    const expectedRule = expected[index];
    if (!actualRule || !expectedRule) return null;
    if (
      normalizeLegacyPermissionAction(actualRule.action) !==
        normalizeLegacyPermissionAction(expectedRule.action) ||
      actualRule.resource !== expectedRule.resource ||
      actualRule.effect !== expectedRule.effect
    ) {
      return null;
    }
  }
  return expected.length;
}

export function legacyPermissionRulesEqual(
  left: readonly LegacyPermissionRule[] | undefined,
  right: readonly LegacyPermissionRule[]
): boolean {
  const actual = left ?? [];
  if (actual.length !== right.length) return false;
  return actual.every(
    (rule, index) =>
      rule.action === right[index]?.action &&
      rule.resource === right[index]?.resource &&
      rule.effect === right[index]?.effect
  );
}
