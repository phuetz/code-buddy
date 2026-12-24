/**
 * Routes Module
 *
 * Exports all route handlers.
 */

export { default as chatRoutes } from './chat.js';
export { default as toolsRoutes } from './tools.js';
export { default as sessionsRoutes } from './sessions.js';
export { default as memoryRoutes } from './memory.js';
export { default as lessonsRoutes } from './lessons.js';
export { default as healthRoutes, createK8sHealthAliases } from './health.js';
export { default as metricsRoutes } from './metrics.js';
export { createCanvasRoutes, createCanvasRouter } from './canvas.js';
export { createWorkflowBuilderRoutes, createWorkflowApiRouter } from './workflow-builder.js';
export { createA2AProtocolRoutes } from './a2a-protocol.js';
export { createACPRoutes } from './acp.js';
export { createDashboardRouter } from './dashboard.js';
export { createCloudTaskRoutes } from './cloud-tasks.js';
export { createWebhookRoutes, createWebhookBodyParsers } from './webhooks.js';
export { default as mobileRoutes } from './mobile.js';
export { mobilePwaRouter, isMobilePwaEnabled } from '../mobile/index.js';
export { createCognitionRoutes } from './cognition.js';
export { default as runsRoutes } from './runs.js';
