/**
 * Classification of Zerobounds API failures into harness `LlmError` codes with
 * messages a person can act on. Codes follow the server's stable `error.code`,
 * never its wording.
 * @module @deepseek-ai/dsh-zerobounds/errors
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { isContextWindowExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode, ProviderRequestId } from '@deepseek-ai/dsh-llm'
import { ZeroboundsApiError, ZeroboundsKeyOriginError, ZeroboundsNoKeyError } from './api.ts'
import { untilLabel, utcLabel } from './format.ts'

const LOGIN_HINT = 'Run `zb login` (or set ZEROBOUNDS_API_KEY) with a key from https://chat.zerobounds.org/keys.'

/**
 * Human wording of when a quota window resets.
 * @param resetsAt - ISO reset time.
 * @returns e.g. `It resets in 4h 38m (Thu 27 Nov 18:41 UTC).`
 */
export function resetSentence(resetsAt: string | null | undefined): string {
  const until = untilLabel(resetsAt ?? null)
  if (until === null) return 'It resets when the current window ends.'
  return `It resets in ${until} (${utcLabel(resetsAt ?? null)}).`
}

function windowName(window: string | undefined, code: string): string {
  if (code === 'key_quota_exceeded') return `this API key's own cap${window === undefined ? '' : ` (per ${window})`}`
  if (window === 'weekly') return 'your weekly limit'
  return 'your 5-hour limit'
}

/**
 * Translate one API failure into an `LlmError`.
 * @param error - the failure from {@link zbFetch} or the stream.
 * @returns the classified error; non-API errors pass through unchanged when already `LlmError`.
 */
export function llmErrorOf(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof ZeroboundsNoKeyError) return new LlmError(error.message, 'MISSING_CREDENTIAL')
  if (error instanceof ZeroboundsKeyOriginError) return new LlmError(error.message, 'AUTH')
  if (!(error instanceof ZeroboundsApiError)) {
    return new LlmError('Zerobounds request failed', 'TRANSPORT', { cause: error })
  }
  const { status, body, code } = error
  const server = body.message ?? ''
  const options = {
    cause: error,
    ...status >= 100 ? { status } : {},
    ...error.retryAfterMs === undefined ? {} : { providerRetryAfterMs: error.retryAfterMs },
    ...error.requestId === undefined ? {} : { requestId: brandString<ProviderRequestId>(error.requestId) },
  }
  const make = (message: string, llmCode: BuiltinLlmFailureCode) => new LlmError(message, llmCode, options)
  if (status === 0) return make(`${server}. Check your network connection.`, 'TRANSPORT')
  switch (code) {
    case 'invalid_api_key': return make(`Zerobounds rejected the API key (missing, wrong or revoked). ${LOGIN_HINT}`, 'AUTH')
    case 'api_key_expired': return make(`Your Zerobounds API key has expired. ${LOGIN_HINT}`, 'AUTH')
    case 'email_unverified': return make('Confirm your email address on chat.zerobounds.org before using the API.', 'AUTH')
    case 'account_suspended': return make('Your Zerobounds account is suspended: it can read but not run chats.', 'AUTH')
    case 'ip_blocked': return make('Zerobounds refused requests from this network address.', 'AUTH')
    case 'quota_exceeded':
    case 'key_quota_exceeded': {
      const credits = typeof body.reset_credits === 'number' ? body.reset_credits : 0
      const banked = code === 'quota_exceeded' && credits > 0
        ? ` You have ${credits} banked reset${credits === 1 ? '' : 's'}: run /usage-reset to start fresh windows now.`
        : ''
      return make(`You've used all of ${windowName(body.window, code)}. ${resetSentence(body.resets_at)}${banked}`, 'QUOTA')
    }
    case 'rate_limit_exceeded': return make('Zerobounds rate limit reached (120 calls a minute). Waiting before retrying.', 'RATE_LIMIT')
    case 'too_many_running': return make('Too many Zerobounds replies are running at once for this key. Waiting before retrying.', 'RATE_LIMIT')
    case 'key_hourly_budget': {
      const until = error.retryAfterMs === undefined ? null : untilLabel(new Date(Date.now() + error.retryAfterMs).toISOString())
      const at = error.retryAfterMs === undefined ? null : utcLabel(new Date(Date.now() + error.retryAfterMs).toISOString())
      const when = until === null ? 'It frees up within the hour.' : `It frees up in ${until} (${at}).`
      // Not retried: waiting out the hour inside a reply would hold the chat for no visible reason.
      const { providerRetryAfterMs: _notRetried, ...rest } = options
      return new LlmError(`This key has used its hourly token budget. ${when}`, 'QUOTA', rest)
    }
    case 'backend_not_allowed': return make('Only Zerobounds staff can choose the backend. Set it back to Auto.', 'INVALID_REQUEST')
    case 'backend_unavailable':
      return make("This model isn't on our GPUs right now. Pick Auto or Tinker as the backend.", 'MODEL_UNSUPPORTED')
    case 'capacity_starting': {
      const wait = error.retryAfterMs === undefined ? '' : ` Retrying in ${Math.ceil(error.retryAfterMs / 1000)}s.`
      return make(`The Zerobounds GPUs are warming up (capacity_starting).${wait}`, 'SERVER')
    }
    case 'model_unavailable_in_region':
      return make(server || "This model isn't available in your region. Pick Latest (the default model) in the model menu.", 'MODEL_UNSUPPORTED')
    case 'model_not_found': return make(`${server || 'Unknown model.'} Pick a model from the model menu.`, 'UNKNOWN_MODEL')
    case 'model_disabled': return make('The model of this Zerobounds session is no longer available. Pick another model or start a new session.', 'MODEL_UNSUPPORTED')
    case 'conversation_ended':
      return make('The model ended this conversation (Zerobounds safety policy). Start a new session to work on something else.', 'CONTENT_REFUSED')
    case 'unsupported_content': return make('This model does not accept images. Choose a Vision model or remove the images.', 'UNSUPPORTED_CONTENT')
    case 'invalid_max_tokens': return make(server || 'max_tokens must be a whole number from 1 to 131,072.', 'INVALID_REQUEST')
    case 'model_error': return make("The Zerobounds model service couldn't reply. Retrying.", 'SERVER')
    case 'no_models':
    case 'models_unavailable': return make('Zerobounds models are unavailable right now. Retrying.', 'SERVER')
    default: break
  }
  if (status === 401 || status === 403) return make(`${server || 'Zerobounds refused the request.'} ${LOGIN_HINT}`, 'AUTH')
  if (status === 429) return make(server || 'Zerobounds rate limit reached.', 'RATE_LIMIT')
  if ((status === 400 || status === 413) && isContextWindowExceededError(server)) return make(server, 'CONTEXT_WINDOW_EXCEEDED')
  if (status === 413) return make('The request exceeds the Zerobounds 4 MiB limit. Compact the conversation and retry.', 'CONTEXT_WINDOW_EXCEEDED')
  if (status >= 500) return make(server || `Zerobounds server error (HTTP ${status}).`, 'SERVER')
  if (status >= 400 && status < 500) return make(server || `Zerobounds refused the request (HTTP ${status}).`, 'INVALID_REQUEST')
  return make(server || `Zerobounds request failed (HTTP ${status}).`, `HTTP_${status}`)
}
