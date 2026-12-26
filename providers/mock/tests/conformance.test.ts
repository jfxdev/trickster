import { describeProviderConformance } from '@trickstarr/provider-testing';
import { describe, it } from 'vitest';
import { mockProvider } from '../src/index.js';
import { scenarios } from './scenarios.js';

describeProviderConformance({ describe, it }, mockProvider, scenarios);
