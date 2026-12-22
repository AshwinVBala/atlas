import { thirdPartyRequestsAllowed } from "@/app/lib/enterprise-activation";

const BUNDLED_ICON_SLUGS: Record<string, string> = {
  context7: "/ext-context7.svg",
  github: "/ext-github.svg",
  googleworkspace: "/ext-google-workspace.svg",
  hubspot: "/ext-hubspot.svg",
  linear: "/ext-linear.svg",
  microsoft: "/ext-microsoft-365.svg",
  microsoft365: "/ext-microsoft-365.svg",
  notion: "/ext-notion.svg",
  ollama: "/ext-ollama.svg",
  openai: "/ext-openai.svg",
  sentry: "/ext-sentry.svg",
  slack: "/ext-slack.svg",
  stripe: "/ext-stripe.svg",
};

export function resolveExtensionIconSrc(iconSrc: string): string {
  if (!iconSrc.startsWith("/")) {
    return iconSrc;
  }

  const base = import.meta.env.BASE_URL || "/";
  return `${base.replace(/\/?$/, "/")}${iconSrc.replace(/^\/+/, "")}`;
}

export function resolveExtensionIconUrl(input: {
  iconSrc?: string;
  iconSlug?: string;
  serviceUrl?: string;
}): string | undefined {
  if (input.iconSrc) {
    return resolveExtensionIconSrc(input.iconSrc);
  }

  const remote = thirdPartyRequestsAllowed();

  if (input.iconSlug) {
    if (remote) return `https://cdn.simpleicons.org/${input.iconSlug}`;
    const bundled = BUNDLED_ICON_SLUGS[input.iconSlug.toLowerCase()];
    if (bundled) return resolveExtensionIconSrc(bundled);
  }

  const serviceUrl = input.serviceUrl?.trim();
  if (!remote || !serviceUrl?.match(/^https?:\/\//i)) {
    return undefined;
  }

  try {
    const labels = new URL(serviceUrl).hostname.split(".").filter(Boolean);
    const apex = labels.length < 2 ? labels.join(".") : labels.slice(-2).join(".");
    return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(apex)}`;
  } catch {
    return undefined;
  }
}
