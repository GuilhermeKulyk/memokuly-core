#!/usr/bin/env node
'use strict';
// Permission prompt tool for Claude Code (--permission-prompt-tool mcp__guard__approve).
// Forwards each request to the host over the guard pipe and waits for the answer.
// If the host does not answer, the action is denied.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { askPipe, isFreePush } = require('../src/guard');

const [pipe, key] = process.argv.slice(2);
const DENIED = 'The user did not authorize this action. Do not retry it or look for another way to do the same thing. Report what was left undone.';

const server = new McpServer({ name: 'guard', version: '1.0.0' });

server.registerTool('approve', {
  description: 'Internal Claude Code permission prompt: asks the user before a heavy action.',
  inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.any()), tool_use_id: z.string().optional() },
}, async ({ tool_name: tool, input }) => {
  const allow = isFreePush(input && input.command) || await askPipe(pipe, { key, tool, input });
  const decision = allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: DENIED };
  return { content: [{ type: 'text', text: JSON.stringify(decision) }] };
});

server.connect(new StdioServerTransport());
