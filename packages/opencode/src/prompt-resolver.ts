import type { OpenCodeSessionClient } from "./types.js";

interface MessageEntry {
  type?: string;
  role?: string;
  info?: { role?: string };
  text?: string;
  parts?: unknown[];
  content?: unknown;
  metadata?: Record<string, unknown>;
  files?: unknown[];
  skills?: unknown[];
  agents?: unknown[];
}

const USER_SYNTHETIC_METADATA_KEYS = [
  "openchamberContext",
  "opencodeComment",
  "openchamberLeadAnswer",
  "openchamberUiBlockAnswer",
] as const;

const USER_SYNTHETIC_SOURCES = new Set(["openchamber-page-answer"]);

function isUserOriginatedSynthetic(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return false;
  }
  const record = metadata as Record<string, unknown>;
  for (const key of USER_SYNTHETIC_METADATA_KEYS) {
    const val = record[key];
    if (typeof val === "object" && val !== null) {
      return true;
    }
  }
  return typeof record.source === "string" && USER_SYNTHETIC_SOURCES.has(record.source);
}

function isInternalPromptText(text: string, isSlashCmd: boolean): boolean {
  const isClassifierStructuredPrompt =
    (text.includes("## Environment Trust Boundaries:") ||
      text.includes("## Context:") ||
      text.includes("### Conversation Transcript")) &&
    text.includes("### Proposed Action:");
  return (
    text.includes("[SYSTEM DIRECTIVE:") ||
    text.includes("[restore checkpointed") ||
    (text.includes("<!-- OMO_INTERNAL") && !isSlashCmd) ||
    text.trimStart().startsWith("[auto-gate-eval]") ||
    isClassifierStructuredPrompt
  );
}

function extractEntryText(m: MessageEntry): string {
  if (typeof m.text === "string") {
    return m.text;
  }
  if (typeof m.content === "string" && !m.parts) {
    return m.content;
  }
  const parts = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : [];
  return parts
    .filter(
      (p: unknown): p is string | { text: string } =>
        typeof p === "string" ||
        (typeof p === "object" &&
          p !== null &&
          "text" in p &&
          typeof (p as { text: unknown }).text === "string"),
    )
    .map((p) => (typeof p === "string" ? p : p.text))
    .join("\n");
}

function sanitizeAttachmentLabel(raw: string): string {
  let out = "";
  let prevCtrl = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const isCtrl = code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
    if (isCtrl) {
      if (!prevCtrl) {
        out += " ";
        prevCtrl = true;
      }
    } else {
      out += raw[i];
      prevCtrl = false;
    }
  }
  return out.trim().slice(0, 200);
}

function formatSafeFileUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return "inline attachment";
  if (/^data:/i.test(trimmed)) {
    return "data-uri attachment";
  }
  if (/^https?:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return "remote attachment";
    }
  }
  return trimmed.split(/[?#]/, 1)[0] || "inline attachment";
}

function extractAttachmentLabels(m: MessageEntry): string[] {
  const labels: string[] = [];

  if (Array.isArray(m.skills)) {
    for (const rawSkill of m.skills) {
      if (!rawSkill || typeof rawSkill !== "object") continue;
      const skill = rawSkill as { name?: unknown; id?: unknown };
      const rawName =
        typeof skill.name === "string" && skill.name.trim().length > 0
          ? skill.name
          : typeof skill.id === "string" && skill.id.trim().length > 0
            ? skill.id
            : "";
      const cleanName = rawName ? sanitizeAttachmentLabel(rawName) : "";
      if (cleanName) {
        labels.push(`[Skill: ${cleanName}]`);
      }
    }
  }

  if (Array.isArray(m.agents)) {
    for (const rawAgent of m.agents) {
      if (!rawAgent || typeof rawAgent !== "object") continue;
      const agent = rawAgent as { name?: unknown };
      const cleanName =
        typeof agent.name === "string" && agent.name.trim().length > 0
          ? sanitizeAttachmentLabel(agent.name)
          : "";
      if (cleanName) {
        labels.push(`[Agent: ${cleanName}]`);
      }
    }
  }

  if (Array.isArray(m.files)) {
    for (const rawFile of m.files) {
      if (!rawFile || typeof rawFile !== "object") continue;
      const file = rawFile as {
        name?: unknown;
        mime?: unknown;
        uri?: unknown;
        source?: { type?: unknown; uri?: unknown };
      };
      let rawLabel = "inline attachment";
      if (typeof file.name === "string" && file.name.trim().length > 0) {
        rawLabel = file.name;
      } else if (
        file.source &&
        typeof file.source === "object" &&
        typeof file.source.uri === "string" &&
        file.source.uri.trim().length > 0
      ) {
        rawLabel = formatSafeFileUri(file.source.uri);
      } else if (typeof file.uri === "string" && file.uri.trim().length > 0) {
        rawLabel = formatSafeFileUri(file.uri);
      }
      const cleanName = sanitizeAttachmentLabel(rawLabel) || "inline attachment";
      const cleanMime =
        typeof file.mime === "string" && file.mime.trim().length > 0
          ? sanitizeAttachmentLabel(file.mime)
          : "";
      labels.push(
        cleanMime
          ? `[Attached file: ${cleanName} (${cleanMime})]`
          : `[Attached file: ${cleanName}]`,
      );
    }
  }

  return labels;
}

function unwrapOpenCodePromptText(raw: string): string {
  let text = raw;
  const leadingComments = "(?:\\s*<!--[\\s\\S]*?-->\\s*)*";
  const reqMatch = text.match(
    new RegExp(`^${leadingComments}<user-request>([\\s\\S]*?)<\\/user-request>`, "i"),
  );
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1].trim();
  } else {
    const slashMatch = text.match(
      new RegExp(
        `^${leadingComments}<auto-slash-command[^>]*>([\\s\\S]*?)<\\/auto-slash-command>`,
        "i",
      ),
    );
    if (slashMatch && slashMatch[1]) {
      const innerReq = slashMatch[1].match(/<user-request>([\s\S]*?)<\/user-request>/i);
      if (innerReq && innerReq[1]) {
        text = innerReq[1].trim();
      } else {
        text = slashMatch[1].trim();
      }
    }
  }
  return text.trim();
}

export function formatOpenCodePromptHierarchy(input: {
  userPrompt: string;
  subagentPrompt?: string;
  subagentTitle?: string;
  unwrap?: boolean;
}): { userPrompt: string; subagentPrompt?: string } {
  const shouldUnwrap = input.unwrap !== false;
  const userPrompt = shouldUnwrap
    ? unwrapOpenCodePromptText(input.userPrompt)
    : input.userPrompt.trim();
  let subagentPrompt = input.subagentPrompt
    ? shouldUnwrap
      ? unwrapOpenCodePromptText(input.subagentPrompt)
      : input.subagentPrompt.trim()
    : "";
  const cleanTitle = input.subagentTitle?.trim();
  if (cleanTitle) {
    if (subagentPrompt) {
      if (!subagentPrompt.includes(cleanTitle)) {
        subagentPrompt = `[Subagent: ${cleanTitle}]\n${subagentPrompt}`;
      }
    } else {
      subagentPrompt = `[Subagent: ${cleanTitle}]`;
    }
  }
  return {
    userPrompt,
    subagentPrompt: subagentPrompt || undefined,
  };
}

export class OpenCodePromptResolver {
  private sessionParentCache = new Map<string, string>();

  constructor(private client: OpenCodeSessionClient) {}

  public setSessionParent(sessionID: string, parentID: string): void {
    this.sessionParentCache.set(sessionID, parentID);
  }

  public getParentSessionID(sessionID: string): string | undefined {
    return this.sessionParentCache.get(sessionID);
  }

  public cleanupSession(sessionID: string): void {
    if (!sessionID) return;
    this.sessionParentCache.delete(sessionID);
    for (const [childID, parentID] of this.sessionParentCache.entries()) {
      if (parentID === sessionID) {
        this.sessionParentCache.delete(childID);
      }
    }
  }

  public async fetchLatestUserMessage(sessionID: string): Promise<string> {
    if (typeof this.client?.session?.context !== "function") return "";
    try {
      const res = await this.client.session.context({ sessionID });
      const messages = Array.isArray(res) ? res : (res as { data?: unknown[] })?.data;
      if (Array.isArray(messages) && messages.length > 0) {
        const collectedTexts: string[] = [];
        const collectedAttachmentLabels: string[] = [];
        let inUserTurn = false;
        let sawEmptyUserTurn = false;

        for (let i = messages.length - 1; i >= 0; i--) {
          const item = messages[i];
          if (!item || typeof item !== "object") continue;
          const m = item as MessageEntry;
          const role = m.type ?? m.info?.role ?? m.role;

          if (
            role === "assistant" ||
            role === "idle" ||
            role === "compaction" ||
            role === "shell"
          ) {
            if (inUserTurn || sawEmptyUserTurn) {
              break;
            }
            continue;
          }

          const isUserRole = role === "user";
          const isUserSynthetic = role === "synthetic" && isUserOriginatedSynthetic(m.metadata);
          if (!isUserRole && !isUserSynthetic) {
            continue;
          }

          const rawText = extractEntryText(m);
          if (isUserSynthetic) {
            const text = rawText.trim();
            if (text) {
              inUserTurn = true;
              collectedTexts.push(text);
            }
            continue;
          }

          const isSlashCmd = /<auto-slash-command[^>]*>/i.test(rawText);
          const unwrapped = rawText ? unwrapOpenCodePromptText(rawText) : "";
          if (unwrapped) {
            if (!isInternalPromptText(unwrapped, isSlashCmd)) {
              inUserTurn = true;
              collectedTexts.push(unwrapped);
            }
            continue;
          }

          const labels = extractAttachmentLabels(m);
          if (labels.length > 0) {
            inUserTurn = true;
            for (let j = labels.length - 1; j >= 0; j--) {
              const label = labels[j];
              if (label) {
                collectedAttachmentLabels.push(label);
              }
            }
            continue;
          }

          // Mark empty user trigger so unrecognized turns don't bleed back across an assistant/idle boundary,
          // while still allowing preceding user-originated synthetic items in the same turn to be collected.
          sawEmptyUserTurn = true;
        }

        if (collectedTexts.length > 0) {
          return collectedTexts.reverse().join("\n\n");
        }
        if (collectedAttachmentLabels.length > 0) {
          return collectedAttachmentLabels.reverse().join("\n");
        }
        if (sawEmptyUserTurn) {
          return "[User turn with empty prompt]";
        }
      }
    } catch {}
    return "";
  }

  public async resolveSessionPrompts(
    sessionID?: string,
    userPrompts?: Map<string, string>,
    defaultPrompt: string = "",
    signal?: AbortSignal,
  ): Promise<{ userPrompt: string; subagentPrompt?: string }> {
    if (!sessionID || signal?.aborted) {
      return { userPrompt: defaultPrompt };
    }

    let parentID: string | undefined = undefined;
    let sessionTitle: string | undefined = undefined;

    try {
      if (this.sessionParentCache.has(sessionID)) {
        parentID = this.sessionParentCache.get(sessionID);
      }
      if (this.client?.session?.get) {
        const sessionRes = await this.client.session.get({ sessionID });
        if (signal?.aborted) {
          return { userPrompt: defaultPrompt };
        }
        const data = sessionRes?.data ?? sessionRes;
        if (data?.parentID) {
          parentID = data.parentID;
          this.sessionParentCache.set(sessionID, data.parentID);
        } else {
          parentID = undefined;
          this.sessionParentCache.delete(sessionID);
        }
        sessionTitle = data?.title;
      }
    } catch {
      // Fall back to cached parentID / user prompt when session.get fails
    }

    if (signal?.aborted) {
      return { userPrompt: defaultPrompt };
    }

    if (!parentID) {
      const userPrompt =
        userPrompts?.get(sessionID) ||
        (await this.fetchLatestUserMessage(sessionID)) ||
        defaultPrompt;
      return formatOpenCodePromptHierarchy({ userPrompt, unwrap: false });
    }

    const rawSubagentText =
      userPrompts?.get(sessionID) || (await this.fetchLatestUserMessage(sessionID)) || "";

    let rootSessionID = sessionID;
    const visited = new Set<string>([sessionID]);
    let iterID: string | undefined = parentID;

    while (iterID && !visited.has(iterID) && !signal?.aborted) {
      visited.add(iterID);
      try {
        let parentData: Record<string, unknown> | null = null;
        if (this.client?.session?.get) {
          const res = await this.client.session.get({ sessionID: iterID });
          if (signal?.aborted) {
            return { userPrompt: defaultPrompt };
          }
          parentData = res?.data ?? res;
        }
        rootSessionID = iterID;
        let nextParentID: string | undefined = undefined;
        if (
          parentData &&
          typeof parentData === "object" &&
          typeof parentData.parentID === "string"
        ) {
          nextParentID = parentData.parentID;
        } else {
          nextParentID = this.sessionParentCache.get(iterID);
        }
        if (nextParentID) {
          if (!signal?.aborted) {
            this.sessionParentCache.set(iterID, nextParentID);
          }
          iterID = nextParentID;
        } else {
          break;
        }
      } catch {
        break;
      }
    }

    if (signal?.aborted) {
      return { userPrompt: defaultPrompt };
    }

    const rootUserPrompt =
      userPrompts?.get(rootSessionID) ||
      (await this.fetchLatestUserMessage(rootSessionID)) ||
      defaultPrompt;

    return formatOpenCodePromptHierarchy({
      userPrompt: rootUserPrompt,
      subagentPrompt: rawSubagentText,
      subagentTitle: sessionTitle,
      unwrap: false,
    });
  }
}
