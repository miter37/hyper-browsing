import type { AppConfig } from "../config";

// Inspect durable fields, never trial inputs. Do not echo the rejected value in errors or logs.
const sensitive = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /(?:\b[a-z]:[\\/]+users[\\/]+|\/(?:home|Users)\/)[\w.-]+[\\/]/i,
  /\b(?:bearer\s+[\w.-]{12,}|gh[pousr]_[\w]{20,}|sk-[\w-]{20,})/i,
  /\b(?:access[_-]?token|authorization|secret|password|passwd|api[_-]?key|sessionid|cookie)\s*[:=]\s*["']?[\w%.-]{5,}/i,
  /[?&](?:q|query|search_query|keyword|email|phone|address|user_id|token|session|auth)=(?![{$<])[^&\s"']+/i,
  /\b(?:\+?\d{1,3}[-. ]?)?\d{2,3}[-. ]\d{3,4}[-. ]\d{4}\b/,
];

export function checkKnowledge(c: AppConfig, value: unknown) {
  if (!c.sharedKnowledgeDir) return;
  JSON.stringify(value, (_, item) => {
    if (typeof item === "string" && sensitive.some(pattern => pattern.test(item))) {
      throw new Error("Remove personal data and credentials. Use placeholders for variable inputs.");
    }
    if (item?.op === "fill" && typeof item.value === "string" && item.value && !/\{[\w.-]+\}/.test(item.value)) {
      throw new Error("Use placeholders for saved fill steps.");
    }
    return item;
  });
}
