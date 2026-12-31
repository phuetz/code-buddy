import { describe, expect, it } from 'vitest';
import {
  filterDueHeartbeatChecklist,
  isHeartbeatSectionDue,
} from '../../src/daemon/heartbeat-schedule.js';

// Heure locale : le module lit getHours()/getDay(). Le 9 novembre 2026 est un lundi.
const lundi0915 = new Date(2026, 10, 9, 9, 15);
const lundi0015 = new Date(2026, 10, 9, 0, 15);
const lundi1015 = new Date(2026, 10, 9, 10, 15);

describe('HEARTBEAT.md : ligne cron à 5 champs', () => {
  it('« 0 9 * * * » (ligne finissant par *) est due à 09:15', () => {
    expect(isHeartbeatSectionDue('SCHEDULE: 0 9 * * *\nBrief quotidien.', lundi0915)).toBe(true);
  });

  it('« 0 9 * * * » n’est pas due à 00:15', () => {
    expect(isHeartbeatSectionDue('SCHEDULE: 0 9 * * *\nBrief quotidien.', lundi0015)).toBe(false);
  });

  it('« 0 9 * * 1-5 » (plage de jours) est due un lundi à 09:15', () => {
    expect(isHeartbeatSectionDue('SCHEDULE: 0 9 * * 1-5\nBrief.', lundi0915)).toBe(true);
  });

  it('« 0 8-18 * * 1 » (plage d’heures) est due un lundi à 10:15', () => {
    expect(isHeartbeatSectionDue('SCHEDULE: 0 8-18 * * 1\nVeille.', lundi1015)).toBe(true);
  });

  it('le filtre branché dans heartbeat.ts garde la section quotidienne à 09:15', () => {
    const checklist = '## Brief\nSCHEDULE: 0 9 * * *\nBrief quotidien.\n\n## Autre\nSCHEDULE: 0 7 * * 5\nVendredi.';
    const filtered = filterDueHeartbeatChecklist(checklist, lundi0915);
    expect(filtered).toContain('Brief quotidien.');
    expect(filtered).not.toContain('Vendredi.');
  });
});
