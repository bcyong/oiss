/**
 * Telling an outage at NVIDIA apart from a wrong answer. When NVIDIA's hosted models answer 5xx (such as 503,
 * "content safety screening is temporarily unavailable"), the question was never answered,
 * so it says nothing about the assistant: the evals count it as not checked, not as failed. The messages matched
 * here are the site's own (proxy.ts, secondLookProxy.ts), never NVIDIA's text.
 */

/**
 * Whether an error message means NVIDIA's model answered 5xx, rather than anything about the answer. "Couldn't
 * reach the model" isn't counted: the server also says that when its own code throws, which is ours to fix.
 */
export function providerDown(message: string | undefined): boolean {
  if (!message) return false;
  return /\banswered 5\d\d\b/.test(message);
}

/** A GitHub Actions annotation, so the run's page names the outage on its own line. Escaped as GitHub asks. */
export function annotate(level: "warning" | "error", title: string, message: string): string {
  const esc = (s: string) => s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return `::${level} title=${esc(title).replaceAll(":", "%3A").replaceAll(",", "%2C")}::${esc(message)}`;
}
