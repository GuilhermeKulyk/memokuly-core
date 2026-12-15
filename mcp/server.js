#!/usr/bin/env node
'use strict';
// MCP server the agents use to read and update the task board.
// Arguments: --agent <id> --key <run key>. When the key is "mission:<id>", the mission's
// project is the default project, so the agent does not need to name it.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const tools = require('../src/tools');

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const ctx = { agent: arg('agent') || 'user', key: arg('key') || '' };

const server = new McpServer({ name: 'orchestrator', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return text(fn(ctx, args)); } catch (e) { return { ...text(`Error: ${e.message}`), isError: true }; }
};

const project = z.string().optional().describe('Project slug or name; defaults to the mission project');
const task = z.string().describe('Task id (t3), public id (ABC-3) or a unique piece of the title');

server.registerTool('list_tasks', {
  description: 'Lists the open tasks of a project.',
  inputSchema: { project, all: z.boolean().optional().describe('Include finished tasks') },
}, wrap(tools.listTasks));

server.registerTool('get_task', {
  description: 'Shows one task with its body and comments.',
  inputSchema: { project, task },
}, wrap(tools.getTask));

server.registerTool('comment_task', {
  description: 'Adds a short comment to a task: a decision, a finding, a blocker or what is left.',
  inputSchema: { project, task, text: z.string().min(3).max(2000) },
}, wrap(tools.commentTask));

server.registerTool('update_task', {
  description: 'Changes the status of a task (todo, doing, review, done, blocked).',
  inputSchema: { project, task, status: z.enum(['todo', 'doing', 'review', 'done', 'blocked']) },
}, wrap(tools.updateTask));

server.registerTool('deliver_task', {
  description: 'Delivers a task for review with a summary, the proof (command, file or link) and the commit.',
  inputSchema: { project, task, summary: z.string().min(3).max(2000), proof: z.string().min(3).max(2000), commit: z.string().optional(), branch: z.string().optional() },
}, wrap(tools.deliverTask));

server.registerTool('approve_task', {
  description: 'Review step: approves a task in review after checking its proof, and closes it (done). Not allowed for the agent that delivered it.',
  inputSchema: { project, task, result: z.string().min(3).max(2000).describe('What you checked and saw') },
}, wrap(tools.approveTask));

server.registerTool('return_task', {
  description: 'Review step: sends a task in review back to doing with the reason (what failed and how to repeat it). Not allowed for the agent that delivered it.',
  inputSchema: { project, task, reason: z.string().min(3).max(2000) },
}, wrap(tools.returnTask));

server.connect(new StdioServerTransport());
