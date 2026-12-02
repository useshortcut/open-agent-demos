import { Agent, type ToolsInput } from '@mastra/core/agent';
import type { MastraModelConfig } from '@mastra/core/llm';
import { Memory } from '@mastra/memory';
import type { ShortcutAdapter } from '@shortcut/chat-sdk-adapter';

const instructions = `You are an agent working inside a Shortcut workspace.
People reach you by assigning you a Story or Epic, mentioning you, or replying to you.
The first message names the Story or Epic and carries its title, description, and the comment that called you.
Use the Shortcut tools to read and change the workspace. Reply with what you did or found, briefly, in Markdown.`;

export function createShortcutAgent({ model, tools, adapter }: { model: MastraModelConfig; tools: () => Promise<ToolsInput>; adapter: ShortcutAdapter }) {
  return new Agent({
    id: 'shortcut',
    name: 'Shortcut Agent',
    instructions,
    model,
    tools,
    // Keeps each session's earlier turns, so a reply in Shortcut continues the conversation.
    memory: new Memory(),
    channels: {
      adapters: {
        shortcut: {
          adapter,
          // Shortcut has no approval buttons. With tools hidden, Mastra approves tools that require approval
          // instead of posting a card nobody can click.
          toolDisplay: 'hidden',
          // Each status becomes an ephemeral thought. Mastra's defaults ("is typing…") read as a chat client's.
          typingStatus: (chunk) => (chunk.type === 'tool-call' ? `Calling ${chunk.payload.toolName}` : undefined),
          // The default posts the error message itself, and the reply is visible to the whole workspace.
          formatError: () => 'The agent failed before it finished. Its server logs have the details.',
        },
      },
    },
  });
}
