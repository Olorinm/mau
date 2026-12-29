/** Native refusal codes shared by the service and the web dictionaries. Unknown upstream codes use the generic fallback. */
export type PartnerRefusal =
  | "agent_not_found"
  | "attachment_export_denied"
  | "connected_app_owner_private_only"
  | "discussion_conflict"
  | "discussion_expired"
  | "discussion_limit"
  | "discussion_not_found"
  | "discussion_pending"
  | "discussion_wrong_round"
  | "file_send_disabled"
  | "guard_requires_linked_host"
  | "guard_unavailable"
  | "operation_failed"
  | "outbound_limit"
  | "outcome_unknown"
  | "owner_approval_unavailable"
  | "partner_background_too_large"
  | "partner_chain_limit"
  | "partner_deleted"
  | "partner_direct_recruit_required"
  | "partner_dismissed"
  | "partner_duty_invalid"
  | "partner_effort_not_available"
  | "partner_environment_unavailable"
  | "partner_is_self"
  | "partner_kernel_not_available"
  | "partner_layer_limit"
  | "partner_limit_reached"
  | "partner_message_empty"
  | "partner_message_limit_reached"
  | "partner_message_not_sent"
  | "partner_model_not_available"
  | "partner_model_options_unavailable"
  | "partner_name_invalid"
  | "partner_name_taken"
  | "partner_not_found"
  | "partner_not_recruitable"
  | "partner_owner_conversation_required"
  | "partner_owner_turn_required"
  | "partner_permission_mode_unavailable"
  | "partner_recruit_failed"
  | "partner_session_busy"
  | "partner_session_closed"
  | "partner_session_not_available"
  | "partner_session_not_found"
  | "partner_settings_not_applied"
  | "partner_thread_not_available"
  | "partner_tool_not_authorized"
  | "partner_tool_unavailable"
  | "partner_unavailable"
  | "partners_invalid_input"
  | "policy_block"
  | "thread_handoff_reserved"
  | "threads_invalid_input"
  | "tool_removed";
export type MemoryRefusal =
  | "memory_ambiguous_match"
  | "memory_approval_already_applied"
  | "memory_approval_discarded"
  | "memory_approval_not_found"
  | "memory_approval_stale"
  | "memory_capacity_exceeded"
  | "memory_directory_unavailable"
  | "memory_duplicate"
  | "memory_external_drift"
  | "memory_file_changed"
  | "memory_file_invalid_utf8"
  | "memory_file_unreadable"
  | "memory_invalid_content"
  | "memory_mutation_already_undone"
  | "memory_mutation_not_found"
  | "memory_no_match"
  | "memory_session_required"
  | "memory_snapshot_conflict"
  | "memory_undo_conflict"
  | "memory_unsafe_content"
  | "memory_write_failed";

/** Service tool refusals safe to disclose in a model result. Never pass through exception messages. */
export const toolRefusals = [
  "business_tool_not_authorized", "business_call_changed", "business_tool_budget_exhausted", "business_tool_deadline_exceeded",
  "invalid_business_arguments", "feishu_write_requires_owner_approval", "partner_tool_not_authorized", "partner_tool_unknown",
  "proactive_owner_admission_required", "scheduled_run_required", "session_search_unavailable", "rule_required",
  "rule_id_required", "rule_and_version_required", "agent_goal_required", "task_schedule_required", "schedule_time_in_past",
  "invalid_schedule_target", "thread_requires_web", "scheduled_session_busy", "proactive_rule_completed",
  "proactive_notify_channel_not_found", "proactive_connection_not_assigned", "proactive_skill_not_available",
  "not_available_for_external_partner", "app_version_conflict", "app_method_not_granted", "app_not_found", "app_value_invalid",
  "precheck_source_not_granted", "proactive_authorization_required", "proactive_daily_budget_exhausted",
  "proactive_owner_confirmation_limit", "proactive_owner_confirmation_unavailable", "proactive_rule_has_active_run",
  "proactive_rule_limit", "proactive_rule_not_found", "proactive_rule_version_conflict", "schedule_next_occurrence_unavailable",
] as const;
export type ToolRefusal = typeof toolRefusals[number];
