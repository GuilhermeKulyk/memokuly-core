#!/usr/bin/env node
'use strict';
// MCP server the agents use to read and update the task board.
// Arguments: --agent <id> --key <run key>. When the key is "mission:<id>", the mission's
// project is the default project, so the agent does not need to name it.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const tools = require('../src/tools');
const marketing = require('../src/marketing').tools;

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const ctx = { agent: arg('agent') || 'user', key: arg('key') || '' };

const server = new McpServer({ name: 'orchestrator', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return text(await fn(ctx, args)); } catch (e) { return { ...text(`Error: ${e.message}`), isError: true }; }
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

server.registerTool('project_status', {
  description: 'Progress of the project: task counts, running missions, tokens, and what waits for the person.',
  inputSchema: { project },
}, wrap(tools.projectStatus));

server.registerTool('all_projects', {
  description: 'Every project at once: goal, progress, task counts, who is working and what waits for the person.',
  inputSchema: {},
}, wrap(tools.allProjects));

server.registerTool('answer_task', {
  description: 'Chat agent only: passes on the answer the person gave to a question or an escalation, and releases the task.',
  inputSchema: { project, task, text: z.string().min(1).max(2000).describe('What the person said, in their words') },
}, wrap(tools.answerTask));

server.registerTool('add_task', {
  description: 'Planner and chat agents only: adds a task to the board. Give it acceptance criteria that can be checked and the tasks it depends on.',
  inputSchema: {
    project, title: z.string().min(3).max(200), body: z.string().max(4000).optional().describe('What to do and why; the context a developer needs'),
    complexity: z.enum(['low', 'medium', 'high']).optional(),
    depends_on: z.array(z.string()).max(20).optional().describe('Ids of tasks that must be finished first'),
    acceptance: z.array(z.string().max(300)).max(20).optional().describe('Checkable criteria: a command, a test, an observable behaviour'),
    priority: z.number().optional().describe('Higher runs first'),
    role: z.enum(['dev', 'person']).optional().describe('"person" for what only the person can do (an account, a payment, a key, a legal decision): it is shown to them at once and no agent works on it'),
  },
}, wrap(tools.addTask));

server.registerTool('update_task', {
  description: 'Changes the status of a task (todo, doing, blocked). Review is reached with deliver_task and done with approve_task.',
  inputSchema: { project, task, status: z.enum(['todo', 'doing', 'blocked']) },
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

// ---------- promotion: drafting posts, and publishing an approved one on the person's phone ----------
const video = z.object({ prompt: z.string().min(10).max(2000), model: z.string().optional(), duration: z.number().int().min(3).max(15).optional(), aspect: z.enum(['9:16', '16:9', '1:1']).optional() });
const postFields = {
  account: z.string().describe('Account id from marketing_brief (a1) or network:handle'),
  type: z.enum(['image', 'video', 'reel', 'story', 'carousel', 'text']),
  caption: z.string().max(2200).describe('The text of the post, without the hashtags'),
  hashtags: z.array(z.string().max(40)).max(30).optional(),
  idea: z.string().max(600).optional().describe('What the picture or video should show, when it does not exist yet'),
  media: z.string().optional().describe('Path of an existing picture or video, absolute or relative to the project folder'),
  video_prompt: video.optional().describe('A video to generate; the person decides whether to pay for it'),
  scheduled_at: z.string().optional().describe('Suggested date and time (ISO 8601)'),
};
server.registerTool('marketing_brief', {
  description: 'Promotion agent: the project, its promotion profile (audience, tone, pillars, what to avoid), the registered accounts and the posts in the queue.',
  inputSchema: { project },
}, wrap(marketing.brief));
server.registerTool('draft_post', {
  description: 'Promotion agent: drafts one post for one account. It waits for the person; nothing is published by this.',
  inputSchema: { project, ...postFields },
}, wrap(marketing.draft));
server.registerTool('revise_post', {
  description: 'Promotion agent: rewrites a post the person sent back for a change. It goes back to waiting for the person.',
  inputSchema: { project, post: z.string().describe('Post id (p3)'), caption: postFields.caption.optional(), hashtags: postFields.hashtags, idea: postFields.idea, media: postFields.media, video_prompt: postFields.video_prompt, type: postFields.type.optional() },
}, wrap(marketing.revise));
const sceneShape = z.object({ visual: z.string().min(10).max(700).describe('One self-contained shot: subject, place, action, camera, light'), narration: z.string().max(500).optional(), text: z.string().max(160).optional().describe('Short words on screen'), seconds: z.number().int().min(3).max(15) });
server.registerTool('video_brief', {
  description: 'Promotion agent: the brief of one video of the studio (subject, context, goal, audience, style, format, target length) and its current script, if any.',
  inputSchema: { project, video: z.string().describe('Video id (v2)') },
}, wrap(marketing.videoBrief));
server.registerTool('write_video_script', {
  description: 'Promotion agent: saves the script of a video: a hook, the scenes in order, and the caption. The person reviews it; generating clips is the person\'s decision.',
  inputSchema: { project, video: z.string(), hook: z.string().max(300), caption: z.string().max(2200).optional(), scenes: z.array(sceneShape).min(1).max(12) },
}, wrap(marketing.videoWrite));
server.registerTool('report_post', {
  description: 'Publishing only: records how publishing the post ended. ok true only when the published post was seen on the screen.',
  inputSchema: { ok: z.boolean(), link: z.string().max(300).optional(), note: z.string().max(600).optional().describe('What blocked the post, or anything the person should know') },
}, wrap(marketing.report));
server.registerTool('phone_share', {
  description: 'Publishing only: copies the post media to the phone and opens the network app on its new-post screen with the media (and the caption, where the app accepts it) attached.',
  inputSchema: { with_caption: z.boolean().optional() },
}, wrap(marketing.share));
server.registerTool('phone_open_app', { description: 'Publishing only: opens the app of the post\'s network on the phone.', inputSchema: {} }, wrap(marketing.open));
server.registerTool('phone_screen', { description: 'Publishing only: lists what is on the phone screen: "x,y [tap] text (label) #id" per line.', inputSchema: {} }, wrap(marketing.screen));
server.registerTool('phone_screenshot', { description: 'Publishing only: a picture of the phone screen, for when phone_screen is not enough.', inputSchema: {} }, async () => {
  try { return { content: [{ type: 'image', data: (await marketing.screenshot(ctx)).toString('base64'), mimeType: 'image/png' }] }; } catch (e) { return { ...text(`Error: ${e.message}`), isError: true }; }
});
server.registerTool('phone_tap', { description: 'Publishing only: taps the phone screen at x,y.', inputSchema: { x: z.number(), y: z.number() } }, wrap(marketing.tap));
server.registerTool('phone_swipe', { description: 'Publishing only: swipes on the phone screen.', inputSchema: { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), ms: z.number().optional() } }, wrap(marketing.swipe));
server.registerTool('phone_type', { description: 'Publishing only: types text into the focused field of the phone.', inputSchema: { text: z.string().min(1).max(2200) } }, wrap(marketing.type));
server.registerTool('phone_key', { description: 'Publishing only: presses BACK, HOME, ENTER, DEL, TAB, APP_SWITCH or WAKEUP.', inputSchema: { key: z.string() } }, wrap(marketing.key));

server.connect(new StdioServerTransport());
