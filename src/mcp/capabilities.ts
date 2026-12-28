export const TOOL_CAPABILITY_IDS = [
  "project_registry",
  "opencode_v2_info",
  "session_list_get_create",
  "session_send_message_async",
  "session_status",
  "session_messages",
  "session_abort",
  "capabilities_model_agent_discovery",
  "session_switch_model_agent",
  "session_list_permissions_forms",
  "session_turn_diff",
  "scoped_file_read_find",
  "vcs_status"
] as const;

export const NATIVE_PERMISSION_CAPABILITY_ID = "model_tool_action_enforcement" as const;
