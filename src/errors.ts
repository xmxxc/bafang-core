import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'database_unavailable',
  'not_found',
  'internal_error',
  'validation_error',
  'fund_not_found',
  'upstream_unavailable',
  'rate_limited',
  'unauthorized',
  'account_deletion_pending',
  'access_token_not_revealable',
  'access_token_encryption_not_configured',
  'wechat_not_configured',
  'wechat_code_invalid',
  'wechat_unavailable',
  'nickname_wechat_required',
  'nickname_rejected',
  'nickname_check_unavailable',
  'qr_browser_invalid',
  'qr_ticket_invalid',
  'qr_ticket_expired',
  'qr_ticket_used',
  'qr_ticket_confirmed',
  'qr_miniprogram_required',
  'github_not_configured',
  'github_state_invalid',
  'github_authorization_failed',
  'github_unavailable',
  'verification_code_expired',
  'verification_code_invalid',
  'verification_code_used',
  'verification_code_max_attempts',
  'email_code_cooldown',
  'email_code_daily_limit',
  'channel_name_conflict',
  'channel_protected',
  'channel_has_positions',
  'login_method_conflict',
  'login_method_type_conflict',
  'login_method_last',
  'login_method_not_found',
  'position_exists',
  'trade_not_cancellable',
  'insufficient_shares',
  'channel_position_conflict',
  'bind_code_web_required',
  'bind_code_expired',
  'bind_code_used',
  'bind_code_invalid',
  'bind_code_not_configured',
  'bind_code_unavailable',
]);

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorResponseSchema = z
  .object({
    error: z.object({
      code: ErrorCodeSchema.openapi({ description: '机器可读的错误码' }),
      message: z.string().openapi({ description: '人类可读的说明' }),
    }),
  })
  .openapi('Error');

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export function errorBody(code: ErrorCode, message: string): ErrorResponse {
  return { error: { code, message } };
}
