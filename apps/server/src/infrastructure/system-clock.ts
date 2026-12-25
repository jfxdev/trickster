import type { Clock } from '@trickster/sdk';

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });
