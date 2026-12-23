import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesOf, runHook, type HookInput } from './hook.ts';
import { nodePath } from './install.ts';

/**
 * The OpenCode plugin. OpenCode has no hook commands, but it loads plugins into its own process, so this calls the same
 * hook code directly and adds the MCP server to OpenCode's settings while it starts.
 */
interface ToolCall {
  tool: string;
  sessionID: string;
  args?: Record<string, unknown>;
}
interface MessagePart {
  id: string;
  type: string;
  sessionID: string;
  messageID: string;
  text?: string;
  synthetic?: boolean;
}

const TOOLS: Record<string, string> = { read: 'Read', edit: 'Edit', multiedit: 'MultiEdit', write: 'Write', bash: 'Bash', patch: 'apply_patch', apply_patch: 'apply_patch' };

export const MemLocks = async ({ directory }: { directory: string }) => {
  const ask = async (input: HookInput): Promise<string> => {
    try {
      const out = await runHook({ cwd: directory, ...input }, 'claude');
      if (typeof out === 'string') return out;
      return (out as { hookSpecificOutput?: { additionalContext?: string } } | null)?.hookSpecificOutput?.additionalContext ?? '';
    } catch {
      return ''; // Never get in the agent's way.
    }
  };

  return {
    config: async (config: { mcp?: Record<string, unknown> }) => {
      const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
      config.mcp = { memlocks: { type: 'local', command: [nodePath(), cli, 'mcp'], enabled: true }, ...config.mcp };
    },

    'chat.message': async ({ sessionID }: { sessionID: string }, { message, parts }: { message: { id: string }; parts: MessagePart[] }) => {
      const prompt = parts.filter((p) => p.type === 'text' && !p.synthetic).map((p) => p.text).join('\n');
      const intro = await ask({ hook_event_name: 'SessionStart', session_id: sessionID, source: 'startup' });
      const related = await ask({ hook_event_name: 'UserPromptSubmit', session_id: sessionID, prompt });
      const text = [intro, related].filter(Boolean).join('\n\n');
      // "synthetic" parts go to the model and are not shown as something the user wrote. Ids sort by time, so this one follows the prompt.
      if (text) parts.push({ id: `prt_zzz${randomBytes(12).toString('hex')}`, type: 'text', sessionID, messageID: message.id, text, synthetic: true });
    },

    'tool.execute.after': async ({ tool, sessionID, args = {} }: ToolCall, output: { output?: unknown }) => {
      const input: HookInput = {
        hook_event_name: 'PreToolUse',
        session_id: sessionID,
        tool_name: TOOLS[tool] ?? tool,
        tool_input: { file_path: args.filePath, command: args.command ?? args.patchText, repo: args.repo },
        cwd: typeof args.workdir === 'string' ? path.resolve(directory, args.workdir) : directory,
      };
      if (!TOOLS[tool] && !/memory_(?:save|update)$/.test(tool)) return;
      if (TOOLS[tool] && !filesOf(input).files.length) return;
      const text = await ask(input);
      if (text && typeof output?.output === 'string') output.output += `\n\n<project-memory>\n${text}\n</project-memory>`;
    },

    'experimental.session.compacting': async ({ sessionID }: { sessionID: string }, output: { context: string[] }) => {
      const text = await ask({ hook_event_name: 'PreCompact', session_id: sessionID });
      if (text) output.context.push(text);
    },

    event: async ({ event }: { event: { type: string; properties?: { sessionID?: string } } }) => {
      // The next message then brings the notes again, because the model no longer has them.
      if (event.type === 'session.compacted') await ask({ hook_event_name: 'SessionStart', session_id: event.properties?.sessionID, source: 'forget' });
    },
  };
};
