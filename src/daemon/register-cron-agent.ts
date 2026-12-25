/**
 * Register the real CodeBuddyAgent as the cron message-task factory.
 * Import this from entry points that run cron without having loaded the agent.
 */

import { CodeBuddyAgent } from '../agent/codebuddy-agent.js';
import { registerCronAgentFactory } from './cron-agent-factory.js';

registerCronAgentFactory((apiKey, baseURL, model, maxToolRounds, useRag) =>
  new CodeBuddyAgent(apiKey, baseURL, model, maxToolRounds, useRag),
);
