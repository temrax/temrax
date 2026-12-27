export type RouterRefusalCode =
  | 'invalid_request'
  | 'worktree_invalid'
  | 'project_files_changed'
  | 'worktree_busy'
  | 'work_limit'
  | 'continuation_invalid'
  | 'role_unassigned'
  | 'authentication_failed'
  | 'launch_failed'
  | 'aborted'
  | 'deadline'
  | 'end_unconfirmed'
  | 'branch_invalid'
  | 'base_unrelated'
  | 'hooks_invalid'
  // The project's data release (REQ-SEC-003) allows no send.
  | 'provider_data_missing'
  | 'provider_data_unreleased'
  | 'attachments_unreleased'
  | 'image_limit_exceeded'
  | 'image_too_large'
  | 'image_invalid'
  | 'route_unsupported'
  | 'fallback_provider'
  | 'provider_mismatch'
  | 'key_missing'
  | 'key_file_refused'
  | 'key_name_shared'
  | 'save_failed'
  | 'view_unbound'
  | 'view_refused'
  | 'view_incomplete'
  | 'request_refused'
  | 'endpoint_mismatch'
  | 'subscription_not_personal';

// A refusal before any provider call. The message names key names and files, never a key value.
export class RouterRefusal extends Error {
  readonly code: RouterRefusalCode;
  // For `view_incomplete`: the binding with the omissions, kept for the gate.
  readonly binding: unknown;

  constructor(code: RouterRefusalCode, message: string, binding: unknown = null) {
    super(`${code}: ${message}`);
    this.name = 'RouterRefusal';
    this.code = code;
    this.binding = binding;
  }
}
