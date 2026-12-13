import { redactText } from "../security.js";
import type { TaskStatus } from "../types.js";
import {
  hasStreamTruncationError, hasStructuredSections, isIncompleteFinishReason, isSuspectedIncompleteNarration,
} from "./turn-helpers.js";

export function appendTurnTelemetryWarnings(
  warnings: string[],
  opts: {
    recoveredErrors?: string[];
    reasoningChars?: number;
    reasoningTokens: number;
    finalStatus?: TaskStatus;
    text?: string;
    toolCalls?: number;
    currentTurnFileCount?: number;
    finishReason?: string;
  },
): void {
  if (opts.recoveredErrors && opts.recoveredErrors.length > 0) {
    warnings.push(
      `Recovered from ${opts.recoveredErrors.length} intermediate OpenCode step error(s) before completion (last: ${redactText(opts.recoveredErrors.at(-1) ?? "").slice(0, 140)}).`,
    );
  }
  if ((opts.reasoningChars ?? 0) >= 1000 && opts.reasoningTokens === 0) {
    warnings.push(
      `Provider reported tokens.reasoning=0 while ${opts.reasoningChars} reasoning chars streamed (reasoning tokens may be folded into tokens.output).`,
    );
  }
  const trimmed = opts.text?.trim() ?? "";
  const streamTruncated = hasStreamTruncationError(opts.recoveredErrors);
  const incompleteFinish = isIncompleteFinishReason(opts.finishReason);
  if (
    opts.finalStatus === "completed"
    && (opts.currentTurnFileCount ?? 0) === 0
    && (incompleteFinish
      || (isSuspectedIncompleteNarration(trimmed) && ((opts.toolCalls ?? 0) >= 3 || streamTruncated))
      || (streamTruncated && trimmed.length < 240 && !hasStructuredSections(trimmed)))
  ) {
    const cause = incompleteFinish
      ? ` finish=${opts.finishReason}`
      : streamTruncated
        ? " following stream truncation"
        : "";
    warnings.push(
      `Suspected incomplete output: worker stopped with a short/truncated response (${trimmed.length} chars after ${opts.toolCalls ?? 0} tool calls${cause}); continue the session with aom_steer_task if a full report was expected.`,
    );
  }
}
