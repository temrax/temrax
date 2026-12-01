export type RouterRefusalCode =
  | 'invalid_request'
  | 'route_unsupported'
  | 'fallback_provider'
  | 'provider_mismatch'
  | 'key_missing'
  | 'key_file_refused'
  | 'save_failed';

// A refusal before any provider call. The message names key names and files, never a key value.
export class RouterRefusal extends Error {
  readonly code: RouterRefusalCode;

  constructor(code: RouterRefusalCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RouterRefusal';
    this.code = code;
  }
}
