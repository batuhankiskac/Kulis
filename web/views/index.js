// views/index.js - the registry of views. Adding a view means one view file and one entry here: its section element, its
// sub-tab, its #hash and its palette command all follow from the entry (views/nav.js, views/palette.js, app.js).
//
// An entry: { id, section, label, paletteLabel?, palettePlace, create(root, ctx) }
//  - id: the #hash and the section element `view-<id>`. section: the top-bar link it belongs to.
//  - label: the sub-tab text; paletteLabel when the command palette says it differently.
//  - Array order is page order and the order of the sub-tabs, except that a section's own view (same id) comes first.
//    palettePlace orders the palette's commands.
//  - create() returns { show?(arg), hide?(), update?(state), resync?(state), onEvent?(type, data, state) }:
//    show/hide when the route changes (show again when only the hash argument did); update to repaint from the page
//    state while showing; resync after an SSE (re)connect and onEvent after every other SSE message, showing or not.
//  - ctx: { fetchJson, select(sessionId), navigate(hash), getSessions(), pins, storage, invalidate() }. A view fetches
//    what only it needs and calls invalidate() to be repainted.
import { createLiveView } from './live.js';
import { createTodayView } from './today.js';
import { createSessionsView } from './sessions.js';
import { createWaitingView } from './waiting.js';
import { createProjectsView } from './projects.js';
import { createBrainView } from './brain.js';
import { createLimitsView } from './limits.js';
import { createBudgetView } from './budget.js';
import { createRunsView } from './runs.js';
import { createToolsView } from './tools.js';
import { createTestsView } from './tests.js';
import { createWasteView } from './waste.js';
import { createTrendsPage } from './trends-page.js';
import { createCommitsView } from './commits.js';
import { createModelsView } from './models.js';
import { createActivityPage } from './activity-page.js';
import { createHealthPage } from './health.js';

export const REGISTRY = [
  { id: 'live', section: 'live', label: 'Live', palettePlace: 1, create: createLiveView },
  { id: 'today', section: 'history', label: 'Today', palettePlace: 6, create: createTodayView },
  { id: 'sessions', section: 'sessions', label: 'All sessions', paletteLabel: 'Sessions', palettePlace: 2, create: createSessionsView },
  { id: 'waiting', section: 'sessions', label: 'Waiting', palettePlace: 3, create: createWaitingView },
  { id: 'projects', section: 'projects', label: 'Projects', palettePlace: 4, create: createProjectsView },
  { id: 'brain', section: 'brain', label: 'Brain', palettePlace: 5, create: (root, ctx) => createBrainView(root, { ...ctx, onSession: ctx.select }) },
  { id: 'limits', section: 'usage', label: 'Limits', palettePlace: 7, create: createLimitsView },
  { id: 'budget', section: 'usage', label: 'Budget', palettePlace: 8, create: createBudgetView },
  { id: 'runs', section: 'sessions', label: 'Workflows', palettePlace: 9, create: createRunsView },
  { id: 'tools', section: 'health', label: 'Tools', palettePlace: 13, create: createToolsView },
  { id: 'tests', section: 'health', label: 'Tests', palettePlace: 14, create: createTestsView },
  { id: 'waste', section: 'usage', label: 'Waste', palettePlace: 15, create: createWasteView },
  { id: 'trends', section: 'history', label: 'Trends', palettePlace: 16, create: createTrendsPage },
  { id: 'commits', section: 'projects', label: 'Commits', palettePlace: 17, create: createCommitsView },
  { id: 'models', section: 'usage', label: 'Models', palettePlace: 10, create: (root, ctx) => createModelsView(root, { ...ctx, fetchStatus: () => ctx.fetchJson('/api/provider-status') }) },
  { id: 'heatmap', section: 'history', label: 'Activity', palettePlace: 11, create: createActivityPage },
  { id: 'health', section: 'health', label: 'Adapters', paletteLabel: 'Health', palettePlace: 12, create: createHealthPage },
];
