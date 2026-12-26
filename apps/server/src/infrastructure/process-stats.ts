import type { ProcessStats } from '../application/ports.js';

const startedAt = Date.now() - process.uptime() * 1000;

export const processStats: ProcessStats = Object.freeze({
  read: () => {
    const { user, system } = process.cpuUsage();
    const { rss, heapUsed } = process.memoryUsage();
    return {
      cpuSeconds: (user + system) / 1e6,
      residentBytes: rss,
      heapUsedBytes: heapUsed,
      startedAt,
    };
  },
});
