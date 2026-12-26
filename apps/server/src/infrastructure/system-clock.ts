import type { Clock } from '@trickstarr/sdk';

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });
